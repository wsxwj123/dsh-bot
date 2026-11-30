# -*- coding: utf-8 -*-
"""探针。场景：用例 `import db` 并真的写库（建表 + 插一条朋友圈）。

只能在总闸自测造出来的「仓库临时副本」里跑：路径里没有 selftest-repo 就拒绝，
不许在真实仓库里执行（万一总闸坏了，真实仓库根会多出 state.db）。
把 db.DB_PATH 写进 GATE_PROBE_OUT 供外面核对。
"""
import json
import os
import time
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[2]
if "selftest-repo" not in str(_ROOT):
    raise RuntimeError("保险：这个探针只许在自测的仓库临时副本里跑，当前 %s" % _ROOT)

import db  # noqa: E402


def test_导入db并写库():
    db.init()
    new_id = db.insert_moment("tbot", int(time.time()), "探针写入", "", {}, "wildcard")
    assert db.get_moment(new_id)["text"] == "探针写入"
    with open(os.environ["GATE_PROBE_OUT"], "w", encoding="utf-8") as f:
        json.dump({"db_path": db.DB_PATH, "env": os.environ.get("BOTLIFE_STATE_DB")}, f)
