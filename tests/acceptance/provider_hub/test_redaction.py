# -*- coding: utf-8 -*-
"""§0.2 脱敏契约 / BRIEF S8「全程日志与页面回显不出现任何 key 明文片段」。

宿主是 17990 适配服务：只留 OAuth 接口的那条；打旧 provider 接口、8765 登录与 /api/styles 的用例
已随 8765 下线删除。
"""
import json

#: 管理接口的前缀：请求真的走到了 cliproxy 的管理接口，桩上才会留下这个前缀的记录
MGMT_PREFIX = "/v0/management/"


def test_cliproxy管理接口回500时_OAuth发起回502_cliproxy_reject且响应里没有管理密钥(api, stub):
    stub.mgmt_status = 500
    code, body = api.post("/hub/api/oauth/start", {"provider": "codex"})
    reached = [r["path"] for r in stub.requests if r["path"].startswith(MGMT_PREFIX)]
    assert reached == [MGMT_PREFIX + "codex-auth-url"], "前提：这条请求要真的打到 cliproxy 的管理接口，桩上实际收到 %r" % (
        [r["path"] for r in stub.requests],)
    assert code == 502, "应为 502，实得 %s：%r" % (code, body)
    assert body == {"error": "cliproxy_reject", "detail": "management API 返回 500"}, body
    assert stub.mgmt_key not in json.dumps(body, ensure_ascii=False), "错误响应里出现了管理密钥原文"
