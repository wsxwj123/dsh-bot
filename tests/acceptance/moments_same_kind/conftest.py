# -*- coding: utf-8 -*-
"""moments_same_kind 的目录夹具：给总闸改道出来的临时库建好表结构。

背景：总闸（tests/conftest.py）把 BOTLIFE_STATE_DB 改道到临时目录之后，`db.DB_PATH` 指向一个
全新的空库。这个目录的用例只替换了 `db.list_moments` 等三个函数，其余走真实 db 的调用
（例如 quota 里写 call_log）原先靠的是仓库根 state.db 里碰巧已经建好的表，换成空库就报
`no such table: call_log`。所以这里在每条用例前对 `db.DB_PATH` 跑一次 `db.init()`（幂等，
只建表）。

保险：`db.DB_PATH` 万一落在仓库目录里（总闸没生效），拒绝执行，绝不在仓库根建库。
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

import pytest


@pytest.fixture(autouse=True)
def _temp_state_db_schema():
    import db
    repo = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
    path = os.path.realpath(db.DB_PATH)
    if os.path.commonpath([path, os.path.realpath(repo)]) == os.path.realpath(repo):
        raise RuntimeError("db.DB_PATH=%s 落在仓库目录里：总闸没有把 BOTLIFE_STATE_DB 改道，拒绝建表" % path)
    db.init()
    yield
