# -*- coding: utf-8 -*-
"""行为清单第 11、12、13、14 条：旧栈的路径、模块、8765 页面服务已下线，README 首屏改指向。"""
import ast
import os
import sys

import pytest

from .conftest import REPO_ROOT

#: 接口文件附录：下线后仓内不再存在的路径
REMOVED_PATHS = [
    "dispatcher", "windows", "plist-templates",
    "install.sh", "restart-bots.example.sh", "stop-bots.example.sh",
    "provider_proxy.py", "bot_stop.py", "retry_backoff.py",
    "scripts/install_cliproxy.sh", "scripts/hub_bootstrap.py", "scripts/setup_keys.py",
    "scripts/setup_keys.sh", "scripts/run_moments_web.sh", "scripts/watch-bot.sh",
    "scripts/selfcheck-test-mode.sh", "scripts/install_compact_hook.py",
    "scripts/compact_group_context.py", "scripts/patch_self_initiate.py",
    "scripts/restart_bot_worker.py", "scripts/proxy_upstream.py",
    "configs/cliproxy.version", "configs/cliproxy.sha256",
    "moments/web.py", "moments/styles_routes.py", "moments/provider_routes.py",
    "moments/hub_auth.py", "moments/image.py",
    "moments/templates/feed.html", "moments/templates/hub.html",
    "moments/templates/hub_provider.html", "moments/templates/login.html",
    "moments/templates/provider.html", "moments/templates/styles.html",
    "channels/chenlulu/.claude/settings.json",
]

#: 接口文件附录：明确保留
KEPT_PATHS = [
    "director.py", "voice-bridge", "voicecall", "channels", "persona-sync",
    "scripts/comfyui_gen.py", "scripts/refresh_obsessions.py", "legacy_config_loader.py",
    "provider_config.py", "claude_cli.py", "moments/post.py", "moments/hub_routes.py",
    "moments/hub_addbot.py",
]

#: 接口文件附录：不可再被 import 的模块名
REMOVED_MODULES = [
    "moments.web", "moments.styles_routes", "moments.provider_routes", "moments.hub_auth",
    "moments.image", "provider_proxy", "bot_stop", "retry_backoff", "scripts.restart_bot_worker",
    "scripts.proxy_upstream", "scripts.hub_bootstrap", "scripts.setup_keys",
]

#: 扫描 import 时跳过的目录名（第三方依赖、缓存、版本库）
_SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", ".devflow"}
_THIS_DIR = os.path.dirname(os.path.abspath(__file__))


@pytest.mark.parametrize("rel", REMOVED_PATHS)
def test_12_已下线路径_仓内不再存在(rel):
    assert not (REPO_ROOT / rel).exists(), "下线后仓内不该再有 %s" % rel


@pytest.mark.parametrize("rel", KEPT_PATHS)
def test_12_明确保留的路径_仍然存在(rel):
    assert (REPO_ROOT / rel).exists(), "接口文件明确保留 %s，它却不在了" % rel


def test_11_python_m_moments_web_找不到模块_退出1(world):
    r = world.run([sys.executable, "-m", "moments.web"], timeout=30, deny_bind=True)
    assert r.returncode == 1, "退出码 %r\nstdout=%s\nstderr=%s" % (r.returncode, r.stdout[-800:], r.stderr[-800:])
    assert "No module named moments.web" in r.stderr, r.stderr[-800:]


def test_11_import_moments_web_抛ModuleNotFoundError(world):
    r = world.run([sys.executable, "-c", "import moments.web"], timeout=30, deny_bind=True)
    assert r.returncode == 1, "退出码 %r\nstderr=%s" % (r.returncode, r.stderr[-800:])
    assert "ModuleNotFoundError: No module named 'moments.web'" in r.stderr, r.stderr[-800:]


@pytest.mark.parametrize("module", REMOVED_MODULES)
def test_14_已删模块名_在仓库根下找不到(world, module):
    code = ("import importlib.util, sys\n"
            "try:\n"
            "    spec = importlib.util.find_spec(%r)\n"
            "except ModuleNotFoundError:\n"
            "    spec = None\n"
            "print('FOUND' if spec is not None else 'ABSENT')\n" % module)
    r = world.run([sys.executable, "-c", code], timeout=30)
    assert r.returncode == 0, r.stderr[-800:]
    assert r.stdout.strip() == "ABSENT", "%s 仍能被找到并 import" % module


def _module_name_of(path):
    rel = os.path.relpath(path, str(REPO_ROOT))[:-3].split(os.sep)
    return rel[:-1] if rel[-1] == "__init__" else rel


def _imports_of(path):
    """返回文件里 import 到的完整模块名集合（含 from X import Y 的 X.Y 形式、相对导入展开）。"""
    with open(path, "rb") as f:
        tree = ast.parse(f.read(), filename=path)
    pkg = _module_name_of(path)
    is_pkg_init = path.endswith("__init__.py")
    names = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(a.name for a in node.names)
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                base = pkg if is_pkg_init else pkg[:-1]
                base = base[:len(base) - (node.level - 1)] if node.level > 1 else base
                mod = ".".join(base + ([node.module] if node.module else []))
            else:
                mod = node.module or ""
            names.add(mod)
            names.update("%s.%s" % (mod, a.name) if mod else a.name for a in node.names)
    return names


def test_14_仓内没有任何Python文件import已删模块():
    removed = set(REMOVED_MODULES)
    offenders = []
    for root, dirs, files in os.walk(str(REPO_ROOT)):
        dirs[:] = [d for d in dirs if d not in _SKIP_DIRS]
        if os.path.abspath(root) == _THIS_DIR:
            continue
        for fn in files:
            if not fn.endswith(".py"):
                continue
            path = os.path.join(root, fn)
            try:
                hits = _imports_of(path) & removed
            except SyntaxError:     # 不是合法的 Python 3 源文件，不可能被 import
                continue
            if hits:
                offenders.append("%s -> %s" % (os.path.relpath(path, str(REPO_ROOT)), sorted(hits)))
    assert offenders == [], "这些文件还在 import 已删模块：\n" + "\n".join(offenders)


def test_13_README首屏_指向claude版仓库与gateway安装说明():
    head = "\n".join((REPO_ROOT / "README.md").read_text(encoding="utf-8").splitlines()[:40])
    assert "euphoriaaaaaa1/claude-tgbot" in head, "README 前 40 行没有指向 claude 版仓库 euphoriaaaaaa1/claude-tgbot"
    assert "gateway/README.md" in head, "README 前 40 行没有指向 gateway/README.md"
