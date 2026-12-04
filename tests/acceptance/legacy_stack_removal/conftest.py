# -*- coding: utf-8 -*-
"""legacy-stack-removal（旧 claude 栈下线）的验收夹具（黑盒）。

只依据 `.devflow/legacy-stack-removal-接口.md`，不读实现代码。全部经对外入口调用
（命令行子进程、17990 适配服务的 HTTP 接口），不 import 被测模块。

隔离（三层）
------------
1. tests/conftest.py 总闸：HUB_LAUNCHCTL / HUB_BUN 是毒丸，HUB_* 目录接缝、DSH_BOT_HOME、
   BOTLIFE_STATE_DB 改道到临时目录。
2. 本目录每条用例再把 HOME、DSH_BOT_HOME、各配置根、频道根、启动项目录钉到本用例的
   tmp_path 下，并在 PATH 最前面放一个只记账、退出 0 的假 launchctl（网关 autostart 直接
   按 PATH 找 launchctl，不看 HUB_LAUNCHCTL）。
3. 所有被测子进程都套 macOS `sandbox-exec`：禁止执行 /bin/launchctl 与 /usr/bin/launchctl，
   禁止一切对外 IP 连接（self_initiate 旧路径会连 17801、life-context 可能连模型），禁止读写
   真实的 ~/.dsh-bot、~/claudebotlife、~/Library/LaunchAgents、~/.claude、~/.claude-tgbot、
   ~/.config/claude-dsh-console。没有 sandbox-exec 的机器整目录跳过。
"""


def _require_total_gate():
    """自检：tests/conftest.py 的总闸没加载，就拒绝运行本目录的用例。

    pytest 只加载「启动目录及其下」的 conftest。cd 到本目录（或它的某个上级子目录）里面
    再起 pytest，总闸不会被加载：HUB_LAUNCHCTL / HUB_BUN 不是毒丸，用例可能碰到真实的
    launchd。总闸导入时在 sys 上留了带本进程 pid 的标记（tests/conftest.py 的
    _STATE_ATTR），这里只认它。自测在 tests/gate_selftest/。
    """
    import os
    import sys
    gate = getattr(sys, "_dsh_bot_test_gate", None)
    if isinstance(gate, dict) and gate.get("pid") == os.getpid():
        return
    here = os.path.dirname(os.path.abspath(__file__))
    tests = here
    while os.path.basename(tests) != "tests" and os.path.dirname(tests) != tests:
        tests = os.path.dirname(tests)
    root = os.path.dirname(tests)
    raise RuntimeError(
        "测试总闸（tests/conftest.py）没有加载，拒绝运行本目录的用例。\n"
        "在子目录里面启动 pytest 时总闸不生效，用例可能碰到真实的 launchd。\n"
        "请从仓库根或 tests/ 目录启动，例如：\n"
        "    cd %s && python3 -m pytest %s" % (root, os.path.relpath(here, root)))


_require_total_gate()
del _require_total_gate

import os
import pwd
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[2]
REAL_HOME = Path(pwd.getpwuid(os.getuid()).pw_dir)
SANDBOX_EXEC = shutil.which("sandbox-exec")
BUN = shutil.which("bun") or str(REAL_HOME / ".bun" / "bin" / "bun")

#: 真实用户资产：子进程既不许读也不许写
_FORBIDDEN_RW = (".dsh-bot", "claudebotlife", "Library/LaunchAgents", ".claude-tgbot",
                 ".config/claude-dsh-console", ".claude/channels")
#: 真实 ~/.claude 其余部分：不许写
_FORBIDDEN_W = (".claude",)

_CLEARED = ("http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
            "no_proxy", "NO_PROXY", "HUB_RESTART_CMD", "MOMENTS_WEB_PORT")

if SANDBOX_EXEC is None:
    pytest.skip("本目录依赖 macOS sandbox-exec 隔离被测子进程，这台机器没有", allow_module_level=True)


def sandbox_profile(allow_local_ports=(), deny_bind=False):
    """拼 sandbox-exec 规则。allow_local_ports：放行到本机这些端口的连接（用例自己在监听时才用）；
    deny_bind：禁止监听任何端口（量「模块已不存在」时，防旧页面服务真的起在 8765 上）。"""
    def q(p):
        return '"%s"' % str(p).replace('"', '\\"')
    rw = " ".join("(subpath %s)" % q(REAL_HOME / p) for p in _FORBIDDEN_RW)
    w = " ".join("(subpath %s)" % q(REAL_HOME / p) for p in _FORBIDDEN_W)
    rules = [
        "(version 1)",
        "(allow default)",
        '(deny process-exec (literal "/bin/launchctl") (literal "/usr/bin/launchctl"))',
        '(deny network-outbound (remote ip "*:*"))',
        "(deny file-read* file-write* %s)" % rw,
        "(deny file-write* %s)" % w,
    ]
    if deny_bind:
        rules.append("(deny network-bind)")
    for port in allow_local_ports:
        rules.append('(allow network-outbound (remote ip "localhost:%d"))' % port)
    return "".join(rules)


def _write_fake_launchctl(bin_dir, log_path):
    bin_dir.mkdir(parents=True, exist_ok=True)
    exe = bin_dir / "launchctl"
    exe.write_text(
        "#!/bin/sh\n"
        "# legacy_stack_removal 的假 launchctl：只记参数，退出 0，绝不转发\n"
        'printf "%%s\\n" "$*" >> \'%s\'\n'
        "exit 0\n" % str(log_path).replace("'", "'\\''"),
        encoding="utf-8")
    os.chmod(exe, 0o755)
    return exe


@pytest.fixture
def world(tmp_path, tmp_path_factory, monkeypatch):
    """每条用例一套临时世界，返回 SimpleNamespace（路径 + env + run）。"""
    temp_root = os.path.realpath(str(tmp_path_factory.getbasetemp()))
    home = tmp_path / "home"
    dsh_home = tmp_path / "dsh-home"
    dsh_cfg = dsh_home / "configs"
    legacy_cfg = tmp_path / "legacy-configs"
    channels = tmp_path / "channels"
    agents = tmp_path / "LaunchAgents"
    for d in (home, dsh_cfg, legacy_cfg, channels, agents):
        d.mkdir(parents=True, exist_ok=True)
    launchctl_log = tmp_path / "fake-launchctl.log"
    fake_bin = tmp_path / "fake-bin"
    _write_fake_launchctl(fake_bin, launchctl_log)

    env = dict(os.environ)
    for k in _CLEARED:
        env.pop(k, None)
    pinned = {
        "HOME": home,
        "USERPROFILE": home,
        "DSH_BOT_HOME": dsh_home,
        "HUB_CONFIGS_DSH_DIR": dsh_cfg,
        "HUB_CONFIGS_DIR": legacy_cfg,
        "CLAUDEBOT_CONFIG_DIR": legacy_cfg,
        "HUB_CHANNELS_DIR": channels,
        "CLAUDEBOT_CHANNELS_ROOT": channels,
        "HUB_LAUNCHAGENTS_DIR": agents,
        "BOTLIFE_STATE_DB": tmp_path / "state.db",
        "CLAUDE_TGBOT_HOME": tmp_path / "tgbot-home",
    }
    for k, v in pinned.items():
        assert os.path.realpath(str(v)).startswith(temp_root + os.sep), "%s 没钉在临时目录：%s" % (k, v)
        env[k] = str(v)
    env["PATH"] = str(fake_bin) + os.pathsep + os.path.dirname(BUN) + os.pathsep + env.get("PATH", "")
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUNBUFFERED"] = "1"
    # 总闸的毒丸保持原样：被测代码若按 HUB_LAUNCHCTL / HUB_BUN 调，总闸会判失败
    assert env.get("HUB_LAUNCHCTL") == os.environ.get("HUB_LAUNCHCTL")

    def run(argv, timeout=120, allow_local_ports=(), extra_env=None, deny_bind=False):
        """在沙箱里、仓库根下跑一条命令，返回 CompletedProcess（stdout/stderr 为 str）。"""
        e = dict(env)
        if extra_env:
            e.update(extra_env)
        cmd = [SANDBOX_EXEC, "-p", sandbox_profile(allow_local_ports, deny_bind)] + [str(a) for a in argv]
        return subprocess.run(cmd, cwd=str(REPO_ROOT), env=e, stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              timeout=timeout, encoding="utf-8", errors="replace")

    def launchctl_calls():
        try:
            return launchctl_log.read_text(encoding="utf-8").splitlines()
        except OSError:
            return []

    return SimpleNamespace(tmp=tmp_path, home=home, dsh_home=dsh_home, dsh_cfg=dsh_cfg,
                           legacy_cfg=legacy_cfg, channels=channels, agents=agents, env=env,
                           run=run, launchctl_calls=launchctl_calls, repo=REPO_ROOT, bun=BUN)
