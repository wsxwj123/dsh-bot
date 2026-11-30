# -*- coding: utf-8 -*-
"""复用 bot_ops 验收目录的沙箱与适配服务夹具。

那套夹具已经把 HOME、DSH_BOT_HOME、配置根、频道目录、LaunchAgents 全部钉在 tmp，
并把 launchctl / bun 换成毒丸；这里只做导入，不复制、不改动。
"""
def _require_total_gate():
    """自检：总闸没加载就拒绝运行（写法同 bot_ops/conftest.py）。必须在导入 bot_ops 之前：
    否则先触发的是 bot_ops 那份自检，提示里给出的启动命令指向 bot_ops 而不是本目录。"""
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

from bot_ops.conftest import (  # noqa: F401
    sandbox, client, launchctl, heartbeat, as_darwin, bun, telegram, botlife_db,
    _no_touch_real, _jobs_reach_terminal,
)
from bot_ops.adapter_util import adapter, console_guard  # noqa: F401
