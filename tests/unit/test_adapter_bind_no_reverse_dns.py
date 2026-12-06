# -*- coding: utf-8 -*-
"""适配服务绑定端口时不反查主机名。

标准库 ``HTTPServer.server_bind`` 会调 ``socket.getfqdn(host)``；反向解析不应答的机器上
（GitHub 托管的 macOS 检查机对 127.0.0.1 约 35 秒）服务要等它超时才开始监听。
这里把 ``socket.getfqdn`` 换成一调就抛错的函数：服务照样起来并应答，且 ``main()`` 走的是这个服务器。
"""
import socket
import threading
import urllib.request

import pytest

from moments import adapter_service as svc

TOKEN = "unit-adapter-token"


def _no_reverse_lookup(*_a, **_k):
    raise AssertionError("绑定端口时不该反查主机名")


@pytest.fixture
def token_env(tmp_path, monkeypatch):
    token_file = tmp_path / "adapter.token"
    token_file.write_text(TOKEN, encoding="utf-8")
    monkeypatch.setenv("DSH_CONSOLE_TOKEN_FILE", str(token_file))
    monkeypatch.setattr(socket, "getfqdn", _no_reverse_lookup)


def test_绑定不反查主机名_照常应答(token_env):
    srv = svc._LoopbackServer("127.0.0.1", 0, svc.create_app())
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        assert srv.server_name == "127.0.0.1"
        assert srv.server_port == port
        req = urllib.request.Request("http://127.0.0.1:%d/adapter/v1/meta" % port,
                                     headers={"Authorization": "Bearer " + TOKEN})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=5) as r:
            assert r.status == 200
    finally:
        srv.shutdown()
        srv.server_close()
        t.join(5)


def test_main_用不反查的服务器在配置的地址上监听(token_env, monkeypatch):
    seen = {}

    class _Recorder:
        def __init__(self, host, port, app):
            seen.update(host=host, port=port, app=app)

        def serve_forever(self):
            seen["served"] = True

    monkeypatch.setattr(svc, "_LoopbackServer", _Recorder)
    monkeypatch.setenv("DSH_CONSOLE_HOST", "127.0.0.1")
    monkeypatch.setenv("DSH_CONSOLE_PORT", "18999")
    assert svc.main() == 0
    assert seen["host"] == "127.0.0.1" and seen["port"] == 18999 and seen.get("served") is True
