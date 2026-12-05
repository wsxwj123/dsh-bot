# -*- coding: utf-8 -*-
"""§0.1 框架级错误必须与业务错误同形状（Flask 默认回 HTML，违反契约）。

三条断言逐条对应 INTERFACE 的断言 A / B / C。
"""
import pytest


def _is_json(resp):
    return "application/json" in (resp.headers.get("Content-Type") or "")


def test_断言C_超大请求体回JSON形状413(client):
    """MAX_CONTENT_LENGTH 未在 INTERFACE 里给出具体值，用 32MB 覆盖任何合理阈值。"""
    big = {"telegram_token": "x" * (32 * 1024 * 1024)}
    r = client.post("/hub/api/bots/test_token", json=big)       # 页面名单内的写接口
    assert r.status_code == 413, "超大体未被 MAX_CONTENT_LENGTH 挡住（实得 %s）" % r.status_code
    assert _is_json(r)
    assert r.get_json().get("error") == "payload_too_large"


@pytest.mark.parametrize("path", ["/hub/api/bots", "/hub/api/oauth/accounts"])
def test_api路径的错误一律是JSON不是HTML(client, path):
    r = client.delete(path)
    assert r.status_code in (404, 405), "期望 404/405，实得 %s" % r.status_code
    assert _is_json(r)
    # 17990 的既有约定：错误体是 {"ok": false, "code": 码名, ...}（8765 的 {"error": ...} 形状不迁移）
    body = r.get_json()
    want = {404: "not_found", 405: "method_not_allowed"}[r.status_code]
    assert body.get("ok") is False and body.get("code") == want, body


# ---------------- ㊳（修订 9，BUG-18）：请求体不是 dict → 400 bad_body，三段通用 ----------------

DICT_BODY_ENDPOINTS = [
    ("post", "/hub/api/oauth/start"),
    ("post", "/hub/api/oauth/submit"),
]


@pytest.mark.parametrize("method,path", DICT_BODY_ENDPOINTS)
def test_顶层数组体一律400_bad_body(client, method, path):
    """没有这条通则时，`body.get(...)` 会抛 AttributeError → 500。"""
    r = getattr(client, method)(path, data="[1,2,3]", content_type="application/json")
    assert r.status_code == 400, "%s %s 实得 %s" % (method.upper(), path, r.status_code)
    assert r.get_json()["error"] == "bad_body"


@pytest.mark.parametrize("path", ["/hub/api/oauth/accounts/codex/deadbeef/activate"])
def test_不读body的端点收到数组体也不许500(client, path):
    """这些端点契约上收 `{}`，内容不看；但也不能因此崩成 500。"""
    r = client.post(path, data="[1,2,3]", content_type="application/json")
    assert r.status_code != 500, "%s 被一个数组体打崩了" % path
    assert "application/json" in (r.headers.get("Content-Type") or "")


def test_重启端点收到数组体也不许500(make_client):
    """单独一条：必须先把重启命令换成假命令，否则真会重启用户的 bot。"""
    c, _ = make_client(HUB_RESTART_CMD="true")
    r = c.post("/hub/api/bots/restart", data="[1,2,3]", content_type="application/json")
    assert r.status_code != 500


