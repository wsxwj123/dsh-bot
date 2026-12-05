# -*- coding: utf-8 -*-
"""hub_routes 第 2 段留下的那把切换锁（``hold_activate_lock``）的单测。

第 2 段原来是 provider CRUD、activate 编排、claude-native、自测与启动 reconcile，
legacy-stack-removal 批 3b 随 8765 一起下线，量那些端点的用例随之删除。留下的锁由第 3 段
OAuth 账户切换使用，它的端到端行为（占锁时 409、释放后恢复）在 test_hub_oauth.py 里；
这里只量锁本身：挂在哪、抢不到时回什么、用完放没放。

只把蓝图挂到裸 Flask 上取一个 app 上下文，不连 cliproxy、不写 settings.json。
"""
import threading
from pathlib import Path

import pytest
from flask import Flask

from moments import cliproxy_client, hub_routes
from moments.provider_model import HubError

_ROOT = Path(__file__).resolve().parents[2]


def register_only():
    app = Flask(__name__, template_folder=str(_ROOT / "moments" / "templates"))
    app.register_blueprint(hub_routes.hub_bp)
    app.config["TESTING"] = True
    return app


@pytest.fixture
def c():
    return register_only().test_client()


def _hold_activate_lock(c):
    """从外面把那把锁抢走 —— 等价于"另一个请求正在写"，且不用 sleep 赌时序。"""
    lock = c.application.extensions.setdefault("hub_activate", threading.Lock())
    assert lock.acquire(blocking=False)
    return lock


# ---------------- BUG-19：切换全段互斥 ----------------

def test_切换被别的切换占着时409_activate_busy(c):
    """抢不到锁不排队，当场 409 activate_busy；锁放开后同一个调用照常进得去。"""
    lock = _hold_activate_lock(c)
    try:
        with c.application.app_context():
            with pytest.raises(HubError) as e:
                with hub_routes.hold_activate_lock():
                    pytest.fail("锁被占着却进去了")
        assert (e.value.status, e.value.error) == (409, "activate_busy")
    finally:
        lock.release()
    with c.application.app_context():
        with hub_routes.hold_activate_lock():
            pass


def test_三个写settings的入口共用同一把锁(c):
    """§3.6 A0：同一把非阻塞锁挂 app.extensions["hub_activate"]，
    第 3 段的 §4.6 OAuth activate 用的就是它（原来另外两个入口已随 8765 下线）。"""
    with c.application.app_context():
        with hub_routes.hold_activate_lock():
            assert c.application.extensions["hub_activate"].locked()
    assert not c.application.extensions["hub_activate"].locked()


# ---------------- 抽查 11：版本印记的文件名 ----------------

def test_版本印记文件名固定为installed_version():
    """已装机器上的印记是原安装脚本写下的 ``$CLIPROXY_DIR/.installed-version``；
    这边换个名字就会永远读不到。对照对象已移出本仓，这里只防本侧改名。"""
    assert cliproxy_client.VERSION_STAMP_NAME == ".installed-version"
