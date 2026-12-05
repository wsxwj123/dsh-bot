# -*- coding: utf-8 -*-
"""旧 claude 栈下线的防回归契约（legacy-stack-removal 方案 D 节）。

D 节第 1 条：全仓（``git ls-files '*.py'``）不许 import 已删模块；第 2 条：已删路径逐项不再被 git 跟踪。
两张清单随删除批次逐批补，只列已经删掉的东西。

D 节第 3 条是生产入口的导入闭包。入口在这里硬编码（不读 LaunchAgents），
用标准库 ``ast`` 收集每个文件里的 ``import`` / ``from`` / ``importlib.import_module`` /
``__import__`` 字面量（函数内的惰性导入也算），沿仓内文件求闭包，断言：

1. 闭包里每个仓内模块名都解析得到仓内文件（不允许悬空导入）；
2. 闭包里没有要下线的模块（8765 旧服务、旧 provider 链、旧安装脚本）；
3. 沙箱子进程里 ``import moments.adapter_service, moments.post, claude_cli`` 能成功，
   且不会顺带把下线模块拉进进程。

"""
import ast
import json
import os
import subprocess
import sys
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[2]

#: 生产入口：网关拉起的脚本、17990 适配服务、五个定时任务（方案 D3）
ENTRIES = [
    "moments/adapter_service.py", "jiwen/tick.py", "scripts/self_initiate.py",
    "scripts/daily_wildcards.py", "scripts/run_logged.py", "scripts/recent_moments.py",
    "scripts/moment_like.py", "scripts/moment_reply.py", "scripts/moment_set_image.py",
    "scripts/moment_delete_comment.py", "scripts/bot_post_moment.py",
    "memory/memory_compactor.py", "life-context.py", "hang_situation.py",
]

#: 方案 D1 的禁用模块（闭包里不许出现）
RETIRED_MODULES = [
    "moments.web", "moments.styles_routes", "moments.provider_routes", "moments.image",
    "moments.hub_auth", "provider_proxy", "bot_stop", "retry_backoff",
    "scripts.proxy_upstream", "scripts.restart_bot_worker", "scripts.hub_bootstrap",
    "scripts.setup_keys", "scripts.install_compact_hook", "scripts.compact_group_context",
]


#: 方案 D1：全仓任何 .py 都不许 import 的模块（已删掉的才列；批 2、批 3b 补）
REPO_BANNED_IMPORTS = [
    "moments.image", "scripts.hub_bootstrap", "scripts.setup_keys",
    "scripts.install_compact_hook", "scripts.compact_group_context", "scripts.patch_self_initiate",
    # 批 3b：8765 服务本体与旧 provider 链
    "moments.web", "moments.styles_routes", "moments.provider_routes", "moments.hub_auth",
    "provider_proxy", "bot_stop", "retry_backoff",
    "scripts.proxy_upstream", "scripts.restart_bot_worker",
]

#: 方案 D2：已删路径（相对仓库根），逐项不许再被 git 跟踪（批 2、批 3b 补）
REMOVED_PATHS = [
    "dispatcher", "windows", "plist-templates",
    "install.sh", "restart-bots.example.sh", "stop-bots.example.sh",
    "scripts/install_cliproxy.sh", "scripts/setup_keys.py", "scripts/setup_keys.sh",
    "scripts/hub_bootstrap.py", "scripts/run_moments_web.sh", "scripts/watch-bot.sh",
    "scripts/selfcheck-test-mode.sh", "scripts/install_compact_hook.py",
    "scripts/compact_group_context.py", "scripts/patch_self_initiate.py",
    "moments/image.py", "channels/chenlulu/.claude/settings.json",
    # 批 3b：8765 服务本体、它独有的页面与路由、旧 provider 链、cliproxy 版本钉
    "moments/web.py", "moments/styles_routes.py", "moments/provider_routes.py", "moments/hub_auth.py",
    "moments/templates/feed.html", "moments/templates/hub.html", "moments/templates/hub_provider.html",
    "moments/templates/login.html", "moments/templates/provider.html", "moments/templates/styles.html",
    "provider_proxy.py", "bot_stop.py", "retry_backoff.py",
    "scripts/restart_bot_worker.py", "scripts/proxy_upstream.py",
    "configs/cliproxy.version", "configs/cliproxy.sha256",
]


def _resolve(name, base):
    """模块名 → 仓内文件 / 命名空间目录 / None。先按仓库根找，再按导入者所在目录找
    （直接运行的脚本，所在目录就是 sys.path[0]）。"""
    parts = name.split(".")
    for root in (_ROOT, base):
        p = root.joinpath(*parts)
        for cand in (p.with_suffix(".py"), p / "__init__.py"):
            if cand.is_file():
                return cand
        if p.is_dir():
            return p          # 没有 __init__.py 的命名空间包（如 scripts/）
    return None


def _is_repo_name(name, base):
    """顶层名落在仓内（仓库根或导入者目录里有同名 .py / 目录）才算仓内模块；其余是标准库或三方库。"""
    top = name.split(".")[0]
    return any((root / (top + ".py")).is_file() or (root / top).is_dir() for root in (_ROOT, base))


def _imported_names(path):
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    names = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names += [a.name for a in node.names]
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                pkg = path.parent
                for _ in range(node.level - 1):
                    pkg = pkg.parent
                prefix = ".".join(pkg.relative_to(_ROOT).parts)
                module = prefix + ("." + node.module if node.module else "")
            else:
                module = node.module
            names.append(module)
            # from pkg import x：x 可能是子模块，也可能只是属性，解析时再分
            names += ["%s.%s" % (module, a.name) for a in node.names if a.name != "*"]
        elif (isinstance(node, ast.Call) and node.args and isinstance(node.args[0], ast.Constant)
              and isinstance(node.args[0].value, str)):
            func = node.func
            fname = func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", "")
            if fname in ("import_module", "__import__"):
                names.append(node.args[0].value)
    return names


def _closure():
    """返回 (闭包内的仓内模块名集合, 闭包内文件集合, 悬空导入列表)。"""
    modules, files, dangling = set(), set(), []
    todo = [_ROOT / e for e in ENTRIES]
    while todo:
        path = todo.pop()
        if path in files:
            continue
        files.add(path)
        base = path.parent
        for name in _imported_names(path):
            if not _is_repo_name(name, base):
                continue
            target = _resolve(name, base)
            if target is None:
                parent = name.rsplit(".", 1)[0] if "." in name else None
                if parent and _resolve(parent, base) is not None:
                    continue      # from pkg import 属性名：不是子模块
                dangling.append("%s: %s" % (path.relative_to(_ROOT).as_posix(), name))
                continue
            modules.add(name)
            if target.is_file():
                todo.append(target)
    return modules, files, dangling


def test_入口都在仓内():
    missing = [e for e in ENTRIES if not (_ROOT / e).is_file()]
    assert missing == [], missing


def test_闭包内每个仓内模块都解析到仓内文件():
    _modules, files, dangling = _closure()
    assert dangling == [], "生产入口的导入闭包里有悬空导入：\n" + "\n".join(dangling)
    # 闭包确实沿着惰性导入走到了几条已知的隐藏边（防止收集逻辑失效后空跑通过）
    rel = {p.relative_to(_ROOT).as_posix() for p in files}
    for must in ("moments/post.py", "claude_cli.py", "legacy_config_loader.py",
                 "provider_config.py", "moments/hub_addbot.py", "hang_situation.py"):
        assert must in rel, "闭包里缺 %s，收集逻辑可能失效" % must


def test_闭包里没有下线模块():
    modules, files, _dangling = _closure()
    retired_files = set()
    for name in RETIRED_MODULES:
        p = _ROOT.joinpath(*name.split("."))
        retired_files |= {p.with_suffix(".py"), p / "__init__.py"}
    hit_names = sorted(modules & set(RETIRED_MODULES))
    hit_files = sorted(p.relative_to(_ROOT).as_posix() for p in files & retired_files)
    assert hit_names == [] and hit_files == [], (hit_names, hit_files)


def test_沙箱子进程导入冒烟(tmp_path):
    """干净解释器（-I，HOME 指 tmp，环境里的旧仓接缝全清掉）里导入三个活路径模块。"""
    home = tmp_path / "home"
    home.mkdir()
    env = {k: v for k, v in os.environ.items() if not k.startswith("CLAUDEBOT_")}
    env.update(HOME=str(home), USERPROFILE=str(home), PYTHONDONTWRITEBYTECODE="1")
    probe = (
        "import json, sys; sys.path.insert(0, sys.argv[1]); "
        "import moments.adapter_service, moments.post, claude_cli; "
        "print(json.dumps(sorted(m for m in json.loads(sys.argv[2]) if m in sys.modules)))"
    )
    r = subprocess.run([sys.executable, "-I", "-c", probe, str(_ROOT), json.dumps(RETIRED_MODULES)],
                       env=env, cwd=str(tmp_path), capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, r.stderr
    assert json.loads(r.stdout.strip().splitlines()[-1]) == [], r.stdout


def _tracked_py_files():
    out = subprocess.run(["git", "ls-files", "-z", "--", "*.py"], cwd=str(_ROOT),
                         capture_output=True, check=True).stdout.decode("utf-8")
    return [_ROOT / f for f in out.split("\0") if f and (_ROOT / f).is_file()]


def test_全仓没有文件import已删模块():
    files = _tracked_py_files()
    assert len(files) > 100, "git ls-files 只拿到 %d 个 .py，收集可能失效" % len(files)
    hits = []
    for path in files:
        for name in _imported_names(path):
            if any(name == m or name.startswith(m + ".") for m in REPO_BANNED_IMPORTS):
                hits.append("%s: %s" % (path.relative_to(_ROOT).as_posix(), name))
    assert hits == [], "仓内还在 import 已删模块：\n" + "\n".join(hits)


def test_已删路径都不再被跟踪():
    """按 git 跟踪判断，不看文件系统：本地被 gitignore 的残留（如 dispatcher/node_modules）不算回归。"""
    left = []
    for p in REMOVED_PATHS:
        out = subprocess.run(["git", "ls-files", "--", p], cwd=str(_ROOT),
                             capture_output=True, text=True, check=True).stdout
        if out.strip():
            left.append(p)
    assert left == [], left
