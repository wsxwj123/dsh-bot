# -*- coding: utf-8 -*-
"""§0.2 脱敏契约 / BRIEF S8「全程日志与页面回显不出现任何 key 明文片段」。

宿主是 17990 适配服务：只留 OAuth 接口的那条；打旧 provider 接口、8765 登录与 /api/styles 的用例
已随 8765 下线删除。
"""
import json

from conftest import provider_payload


def test_cliproxy管理密钥不出现在任何错误响应里(api, stub):
    stub.mgmt_status = 500
    for path, method in (("/hub/api/oauth/start", "post"),):
        code, body = getattr(api, method)(path, provider_payload())
        assert code in (400, 500, 502, 503), "%s 实得 %s" % (path, code)
        assert stub.mgmt_key not in json.dumps(body, ensure_ascii=False)


