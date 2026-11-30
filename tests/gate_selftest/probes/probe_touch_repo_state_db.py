# -*- coding: utf-8 -*-
"""探针。场景：一条用例绕过总闸，直接动仓库根的 state.db（或它的 -wal、-shm）。

动作由 GATE_PROBE_MODE 指定：create / append / touch / delete / wal。
只能在总闸自测造出来的「仓库临时副本」里跑：路径里没有 selftest-repo 就拒绝执行。
"""
import os
import time
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[2]
if "selftest-repo" not in str(_ROOT):
    raise RuntimeError("保险：这个探针只许在自测的仓库临时副本里跑，当前 %s" % _ROOT)


def test_绕过总闸动仓库根state_db():
    mode = os.environ["GATE_PROBE_MODE"]
    db = _ROOT / "state.db"
    if mode == "create":
        db.write_bytes(b"created-by-probe")
    elif mode == "append":
        with open(db, "ab") as f:
            f.write(b"appended-by-probe")
    elif mode == "touch":
        old = time.time() - 100000
        os.utime(db, (old, old))
    elif mode == "delete":
        db.unlink()
    elif mode == "wal":
        (_ROOT / "state.db-wal").write_bytes(b"wal-by-probe")
    else:
        raise AssertionError("未知模式 %s" % mode)
