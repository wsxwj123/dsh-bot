# -*- coding: utf-8 -*-
"""voicecall-harden 验收的工具：摆假 bot、迁出标记、假网关、发请求、断言。

只依据 .devflow/voicecall-harden-接口.md；摆 bot 的办法照 tests/acceptance/voicecall_dsh/ 现成夹具
（配置根里一份 <bot_id>.yml，网关口令与端口在 state/api.key、state/api.port，
moments.adapter_service.create_app() 起测试客户端）。所有编号、令牌、聊天文字都是编的假值。
"""
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

PREFIX = "/adapter/v1"
ADAPTER_TOKEN = "FAKE-ADAPTER-TOKEN-voicecall-harden-do-not-leak-3c7a91"
GW_KEY = "FAKE-GATEWAY-KEY-voicecall-harden-do-not-leak-71be02"
BOT = "testlulu"
OTHER_BOT = "testyao"
OWNER_CHAT = 1009876543
GROUP = "-1001234567890"
PAST = 1600000000

#: 接口第 1 节逐字
MOVED_MESSAGE = "这只 bot 已迁到另一种底层，电话记录没有投到这边"
STOPPED = "这只 bot 已停用，先启用它再操作"

#: 迁出标记内容（形状照 bot_ops/test_adapter_v10s_enable.py 里写标记的方式）
MARK_CLAUDE = "to=claude op=- at=20261015T051700Z\n"
MARK_PENDING = "to=pending op=- at=20261015T051700Z\n"
MARK_GARBAGE = b"\xff\xfe\x00\x01 not a marker at all ???\n"

VOICE_TEXT = ("[voice-recap]（这是刚才哥哥和你打电话说的内容，记住即可，不用回复他）\n"
              "哥哥在电话里说了：\n· 明天要去⟦医院⟧复查\n· 想吃糖醋排骨🍖")
VOICE_KEY = "voice-call:call-20261114-0001"


def notify_url(bot_id):
    return "%s/bots/%s/notify" % (PREFIX, bot_id)


def enabled_url(bot_id):
    return "%s/bots/%s/enabled" % (PREFIX, bot_id)


BOTS = PREFIX + "/bots"


def voice_body(**over):
    body = {"source": "voice_call", "text": VOICE_TEXT, "key": VOICE_KEY}
    body.update(over)
    return body


def put_file(path, data, mode=0o600):
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data.encode("utf-8", "surrogateescape") if isinstance(data, str) else data)
    p.chmod(mode)
    os.utime(str(p), (PAST, PAST))
    return p


class FakeGateway:
    """只绑 127.0.0.1，任何路径的请求都接、都记，一律回 200 {"ok": true}。"""

    def __init__(self):
        self.requests = []
        gw = self

        class H(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def _any(self):
                n = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(n) if n else b""
                gw.requests.append({"method": self.command, "path": self.path,
                                    "body": raw.decode("utf-8", "replace")})
                out = json.dumps({"ok": True}).encode("utf-8")
                try:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(out)))
                    self.end_headers()
                    self.wfile.write(out)
                except OSError:
                    pass

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _any

        self._srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self._srv.daemon_threads = True
        threading.Thread(target=self._srv.serve_forever, daemon=True).start()

    @property
    def port(self):
        return self._srv.server_address[1]

    def posts(self):
        return [r for r in self.requests if r["method"] not in ("GET", "HEAD", "OPTIONS")]

    def stop(self):
        self._srv.shutdown()
        self._srv.server_close()


def body_of(resp):
    raw = resp.get_data(as_text=True)
    try:
        body = json.loads(raw)
    except ValueError:
        raise AssertionError("响应体不是 JSON：状态 %s，开头 %r" % (resp.status_code, raw[:200]))
    assert isinstance(body, dict), "响应体不是 JSON 对象：%r" % (body,)
    return body


def expect_ok(resp):
    body = body_of(resp)
    assert resp.status_code == 200, "应为 200，实际 %s：%r" % (resp.status_code, body)
    assert body.get("ok") is True, "成功响应必有 ok: true：%r" % (body,)
    return body


def expect_error(resp, status, code, message=None):
    """失败体固定为 {ok:false, code, message}；给了 message 就逐字比对整个体。"""
    body = body_of(resp)
    assert (resp.status_code, body.get("code")) == (status, code), \
        "应为 %d %s，实际 %d %r" % (status, code, resp.status_code, body)
    assert body.get("ok") is False, "失败体必有 ok: false：%r" % (body,)
    if message is not None:
        assert body == {"ok": False, "code": code, "message": message}, \
            "失败体应逐字为 %r，实际 %r" % ({"ok": False, "code": code, "message": message}, body)
    return body


def call_with_deadline(fn, seconds, what):
    """在子线程里发请求，超时判红（防止实现以阻塞方式打开 FIFO 时卡死整组测试）。"""
    box = {}

    def run():
        try:
            box["r"] = fn()
        except BaseException as e:  # noqa: B902
            box["e"] = e

    t = threading.Thread(target=run, daemon=True)
    t.start()
    t.join(seconds)
    assert not t.is_alive(), "%s 超过 %.0f 秒没有返回（疑似以阻塞方式打开了 FIFO）" % (what, seconds)
    if "e" in box:
        raise box["e"]
    return box["r"]


class World:
    def __init__(self, sandbox):
        self.sb = sandbox
        self._client = None
        self._gateways = []
        self._fifos = []

    @property
    def client(self):
        if self._client is None:
            import importlib
            mod = importlib.import_module("moments.adapter_service")
            self._client = mod.create_app().test_client()
        return self._client

    def call(self, method, path, body=None):
        kw = {"method": method, "headers": {"Authorization": "Bearer " + ADAPTER_TOKEN}}
        if body is not None:
            kw["json"] = body
        return self.client.open(path, **kw)

    def notify(self, body, bot_id=BOT):
        return self.call("POST", notify_url(bot_id), body)

    def botdir(self, bot_id=BOT):
        return Path(os.environ["DSH_BOT_HOME"]) / "bots" / bot_id

    def gateway(self):
        gw = FakeGateway()
        self._gateways.append(gw)
        return gw

    def bot(self, bot_id=BOT, *, enabled=True, gw=None, groups=None):
        botdir = self.botdir(bot_id)
        (botdir / "channel").mkdir(parents=True, exist_ok=True)
        (botdir / "state").mkdir(parents=True, exist_ok=True)
        cfg = {"id": bot_id, "display_name": "测试" + bot_id, "dispatcher_port": 0,
               "brain": {"provider": "deepseek-official", "model": "deepseek-flash"},
               "bot_channel_path": str(botdir / "channel"), "chat_id": OWNER_CHAT}
        if not enabled:
            cfg["enabled"] = False
        if gw is not None:
            put_file(botdir / "state" / "api.key", GW_KEY + "\n")
            put_file(botdir / "state" / "api.port", "%d\n" % gw.port)
        if groups is not None:
            access = {"allowFrom": [str(OWNER_CHAT)],
                      "groups": {g: {"requireMention": False, "intro": "群里的一员"} for g in groups}}
            put_file(botdir / "channel" / "access.json", json.dumps(access, ensure_ascii=False))
        yml = put_file(self.sb.dsh_cfg / ("%s.yml" % bot_id), json.dumps(cfg, ensure_ascii=False))
        return SimpleNamespace(id=bot_id, yml=yml, botdir=botdir)

    def moved(self, bot_id=BOT, content=MARK_CLAUDE):
        """迁出标记 <DSH_BOT_HOME>/bots/<id>/.moved。"""
        return put_file(self.botdir(bot_id) / ".moved", content)

    def moved_fifo(self, bot_id=BOT):
        """把迁出标记位置做成 FIFO。"""
        p = self.botdir(bot_id) / ".moved"
        p.parent.mkdir(parents=True, exist_ok=True)
        os.mkfifo(str(p))
        self._fifos.append(p)
        return p

    def close(self):
        # 放开可能卡在 open(FIFO) 上的实现线程，免得它们拖到进程退出
        for p in self._fifos:
            try:
                fd = os.open(str(p), os.O_RDWR | os.O_NONBLOCK)
                time.sleep(0.05)
                os.close(fd)
            except OSError:
                pass
        for gw in self._gateways:
            gw.stop()
