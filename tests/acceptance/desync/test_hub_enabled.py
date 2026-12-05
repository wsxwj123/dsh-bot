"""需求⑤（公开管理台）：POST /hub/api/bots/<id>/enabled 响应契约（INTERFACE §10.6）。
Flask test client + HUB_CONFIGS_DIR；subprocess 全部打桩为抛错（r5 不调 launchctl，调了就失败）。
宿主是 17990 适配服务（`moments.adapter_service.create_app()`），每个请求带对的令牌；
令牌文件、CLAUDE_TGBOT_HOME、HUB_ENV_FILE 都钉在本例的 tmp（HOME 由 iso 钉住）。

2026-10-12 同步：`INTERFACE-新系统bot运维.md` 第 6 稿 §4b 把这个端点收成「只对新系统的 bot 开放」。
本目录的 bot 都造在旧系统配置根（HUB_CONFIGS_DIR）下，所以原先断言「200 + 写盘」的三条改成
「404 + 配置文件一个字节不动」。写盘成功那一面由 tests/acceptance/bot_ops 覆盖（那里有新系统配置根
与假 launchctl）。形状错（400）与不存在（404）两类预期没变。
"""
import os
import subprocess
import sys
from pathlib import Path

import pytest

from test_producers_enabled import cfg

# 17990 宿主的令牌客户端照 bot_ops/adapter_util.py 的写法复用；bot_ops 是 tests/acceptance 下的包
if str(Path(__file__).resolve().parents[1]) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from bot_ops.adapter_util import hub_test_client  # noqa: E402


@pytest.fixture
def hub(iso, registry, monkeypatch):
    def boom(*a, **k):
        raise AssertionError("subprocess 被调用（r5 不得调 launchctl 等）")
    for n in ("run", "Popen", "call", "check_call", "check_output"):
        monkeypatch.setattr(subprocess, n, boom)
    os.makedirs(os.path.join(iso["root"], "tgbot-home"), exist_ok=True)
    monkeypatch.setenv("CLAUDE_TGBOT_HOME", os.path.join(iso["root"], "tgbot-home"))
    monkeypatch.setenv("HUB_ENV_FILE", os.path.join(iso["root"], "hub.env"))
    return hub_test_client(iso["root"], monkeypatch)


def _yml(iso, bot):
    return open(os.path.join(iso["cfg"], f"{bot}.yml"), "rb").read()


def test_enabled_false_旧系统的bot_404_yml字节不变_不进停止集合(iso, registry, hub):
    cfg(iso, "bot2", True)
    before = _yml(iso, "bot2")
    r = hub.post("/hub/api/bots/bot2/enabled", json={"enabled": False})
    assert r.status_code == 404, r.data
    body = r.get_json()
    assert body["error"] == "bot_not_found" and "ok" not in body, body
    assert _yml(iso, "bot2") == before
    assert "bot2" not in registry.disabled_ids_safe()


def test_enabled_true_旧系统的bot_404_yml字节不变_仍在停止集合(iso, registry, hub):
    cfg(iso, "bot2", False)
    before = _yml(iso, "bot2")
    r = hub.post("/hub/api/bots/bot2/enabled", json={"enabled": True})
    assert r.status_code == 404, r.data
    body = r.get_json()
    assert body["error"] == "bot_not_found" and "ok" not in body, body
    assert _yml(iso, "bot2") == before
    assert "bot2" in registry.disabled_ids_safe()


def test_enabled_非布尔_400_bad_body_yml不变(iso, registry, hub):
    cfg(iso, "bot2", True)
    before = _yml(iso, "bot2")
    r = hub.post("/hub/api/bots/bot2/enabled", json={"enabled": "no"})
    # r7 §10.6 定死：既有 HubError 形状 {"error","detail"}，无 ok 键
    body = r.get_json()
    assert r.status_code == 400 and body["error"] == "bad_body"
    assert "ok" not in body and "detail" in body
    assert _yml(iso, "bot2") == before


def test_enabled_缺键或非JSON_400_yml不变(iso, registry, hub):
    cfg(iso, "bot2", True)
    before = _yml(iso, "bot2")
    for r in (hub.post("/hub/api/bots/bot2/enabled", json={}),
              hub.post("/hub/api/bots/bot2/enabled", data="not json", content_type="application/json")):
        assert r.status_code == 400 and r.get_json()["error"] == "bad_body" and "ok" not in r.get_json()
    assert _yml(iso, "bot2") == before


def test_enabled_bot不存在_404(iso, registry, hub):
    r = hub.post("/hub/api/bots/ghost/enabled", json={"enabled": True})
    assert r.status_code == 404


def test_enabled_旧系统的bot重复同值_两次都404_响应相同_yml字节不变(iso, registry, hub):
    cfg(iso, "bot2", True)
    before = _yml(iso, "bot2")
    r1 = hub.post("/hub/api/bots/bot2/enabled", json={"enabled": False})
    r2 = hub.post("/hub/api/bots/bot2/enabled", json={"enabled": False})
    assert (r1.status_code, r1.get_json()) == (r2.status_code, r2.get_json())
    assert r1.status_code == 404 and _yml(iso, "bot2") == before


def test_enabled_中文bot名_不5xx_且非200时yml不变(iso, registry, hub):
    # 契约未定 bot id 字符集：只要求不崩（非 5xx）；若拒绝则 yml 字节不变，若接受则 yml 变为 false
    cfg(iso, "陈璐璐", True)
    before = _yml(iso, "陈璐璐")
    r = hub.post("/hub/api/bots/陈璐璐/enabled", json={"enabled": False})
    assert r.status_code < 500, r.data
    assert (r.status_code == 200 and b"enabled: false" in _yml(iso, "陈璐璐")) or _yml(iso, "陈璐璐") == before
