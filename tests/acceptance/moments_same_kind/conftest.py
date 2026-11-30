# -*- coding: utf-8 -*-
"""moments_same_kind 的目录夹具：给总闸改道出来的临时库建好表结构。

背景：总闸（tests/conftest.py）把 BOTLIFE_STATE_DB 改道到临时目录之后，`db.DB_PATH` 指向一个
全新的空库。这个目录的用例只替换了 `db.list_moments` 等三个函数，其余走真实 db 的调用
（例如 quota 里写 call_log）原先靠的是仓库根 state.db 里碰巧已经建好的表，换成空库就报
`no such table: call_log`。所以这里在每条用例前对 `db.DB_PATH` 跑一次 `db.init()`（幂等，
只建表）。

保险（白名单）：`db.DB_PATH` 必须在总闸会话目录或 pytest 临时目录之下，否则拒绝执行。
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
import sys

import pytest


def _assert_db_path_is_temp(db_path, tmp_path_factory):
    """白名单保险：db.DB_PATH 的 abspath 与 realpath 都必须落在总闸会话目录，或 pytest 临时基目录之下。

    不能只比「是否在仓库目录内」：生产树的仓库根 state.db 是指向仓库外真库的软链，realpath
    会解析到仓库外而被放行。取不到总闸目录也拒绝。

    前提：pytest 的 --basetemp 不得指向仓库、真库所在目录或它们的上级，否则白名单里的
    「pytest 临时目录」会把它们一并放行。

    同一份判定在两处各写了一遍（不合并）：本函数与 tests/acceptance/provider_hub/test_compat.py 里的
    `_assert_db_path_is_temp`，改一处要同改另一处。
    """
    gate = getattr(sys, "_dsh_bot_test_gate", None)
    gate_dir = gate.get("dir") if isinstance(gate, dict) else None
    roots = []
    for base in (gate_dir, str(tmp_path_factory.getbasetemp())):
        if base:
            roots += [os.path.abspath(base), os.path.realpath(base)]
    if not gate_dir:
        pytest.fail("取不到总闸会话目录，拒绝对 db.DB_PATH 建表", pytrace=False)
    for form in (os.path.abspath(db_path), os.path.realpath(db_path)):
        if not any(os.path.commonpath([form, r]) == r for r in roots):
            pytest.fail(
                "db.DB_PATH=%s（解析为 %s）不在总闸会话目录或 pytest 临时目录之下：总闸没有把 "
                "BOTLIFE_STATE_DB 改道，拒绝建表，避免对真库（含软链指向的库）跑迁移或写行"
                % (db_path, form), pytrace=False)


@pytest.fixture(autouse=True)
def _temp_state_db_schema(tmp_path_factory):
    import db
    _assert_db_path_is_temp(db.DB_PATH, tmp_path_factory)
    db.init()
    yield
