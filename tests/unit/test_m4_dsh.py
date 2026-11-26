# -*- coding: utf-8 -*-
"""M4：Python 周边接新网关——旧通知里的 Bash 命令换成工具用法、给网关投递系统消息、
管理台换新系统 bot 的模型、查别的 bot 的朋友圈不列私密圈。"""
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest
from flask import Flask

ROOT = Path(__file__).resolve().parents[2]
TOKEN = "TESTONLY-api-key"

import gateway_client  # noqa: E402


class _FakeGateway(BaseHTTPRequestHandler):
    calls = []
    model = {"provider": "deepseek-official", "model": "deepseek-flash"}

    def log_message(self, *a):
        pass

    def _reply(self, code, obj):
        data = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _authed(self):
        if self.headers.get("authorization") != f"Bearer {TOKEN}":
            self._reply(401, {"error": "unauthorized"})
            return False
        return True

    def do_GET(self):
        if not self._authed():
            return
        type(self).calls.append(("GET", self.path, None))
        self._reply(200, {"current": type(self).model, "config": {"provider": "deepseek-official", "model": "deepseek-flash"},
                          "choices": [{"provider": "deepseek-official", "model": "deepseek-flash"},
                                      {"provider": "deepseek-official", "model": "deepseek-v4-pro"}]})

    def do_POST(self):
        if not self._authed():
            return
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        type(self).calls.append(("POST", self.path, body))
        if self.path == "/v1/inject":
            return self._reply(200, {"ok": True, "id": 1, "duplicate": False})
        spec = body.get("spec")
        if spec == "deepseek-official/deepseek-v4-pro":
            type(self).model = {"provider": "deepseek-official", "model": "deepseek-v4-pro"}
            return self._reply(200, {"ok": True, "text": "已换成 deepseek-official / deepseek-v4-pro", "current": type(self).model})
        return self._reply(400, {"ok": False, "text": f"没有 {spec} 这个模型。", "current": type(self).model})


@pytest.fixture
def gateway(tmp_path, monkeypatch):
    """新系统 bot5（state 里有口令和端口）+ 旧系统 bot1（没有）；两套配置目录都指到 tmp"""
    _FakeGateway.calls = []
    _FakeGateway.model = {"provider": "deepseek-official", "model": "deepseek-flash"}
    srv = HTTPServer(("127.0.0.1", 0), _FakeGateway)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    bot = tmp_path / "bots" / "bot5"
    (bot / "channel").mkdir(parents=True)
    (bot / "state").mkdir()
    (bot / "state" / "api.key").write_text(TOKEN + "\n", encoding="utf-8")
    (bot / "state" / "api.port").write_text(str(srv.server_port), encoding="utf-8")
    old = tmp_path / "old" / "channel"
    old.mkdir(parents=True)
    # bot5 在新系统那份配置目录、bot1 在旧系统那份：管理台两套都读（moments/config_sources），
    # 但 /hub/dsh-model 只认新系统那份里的 bot。
    cfgs = tmp_path / "configs"
    cfgs.mkdir()
    dsh_cfgs = tmp_path / "dsh-configs"
    dsh_cfgs.mkdir()
    (dsh_cfgs / "bot5.yml").write_text(f"id: bot5\ndisplay_name: 五号\nbot_channel_path: {json.dumps(str(bot / 'channel'))}\n", encoding="utf-8")
    (cfgs / "bot1.yml").write_text(f"id: bot1\nbot_channel_path: {json.dumps(str(old))}\n", encoding="utf-8")
    monkeypatch.setenv("HUB_CONFIGS_DIR", str(cfgs))
    monkeypatch.setenv("HUB_CONFIGS_DSH_DIR", str(dsh_cfgs))
    yield str(bot / "channel"), str(old)
    srv.shutdown()


def test_旧通知里的Bash命令换成工具用法():
    old = ('想回就用 Bash 工具执行：\n'
           'python3 /x/scripts/moment_reply.py 12 0 "<你的回复>" [--image <图片路径>]\n'
           '想点赞：python3 /x/scripts/moment_like.py 12\n'
           '要配图就用 novelai-skill 生成')
    new = gateway_client.for_dsh(old)
    assert "Bash" not in new and "python3" not in new and "novelai-skill" not in new
    assert "moments 工具：action=reply，moment_id=12，parent_comment_id=0" in new
    assert "moments 工具：action=like，moment_id=12" in new
    assert "generate_image 工具" in new


def test_投递系统消息_带口令和电话里bot说过的话(gateway):
    ch, old = gateway
    assert gateway_client.available(ch) is True
    assert gateway_client.available(old) is False
    assert gateway_client.inject(ch, "42", "⟦系统·电话⟧ 回顾", "call", "k1", bot_lines=["三点提醒你"]) is True
    method, path, body = _FakeGateway.calls[-1]
    assert (method, path) == ("POST", "/v1/inject")
    assert body == {"chat_id": "42", "source": "call", "text": "⟦系统·电话⟧ 回顾", "key": "k1", "bot_lines": ["三点提醒你"]}


def _hub_client():
    from moments.hub_routes import hub_bp
    app = Flask(__name__, template_folder=str(ROOT / "moments" / "templates"))
    app.register_blueprint(hub_bp)
    return app.test_client()


_SAVE_PROVIDER = "/hub/api/dsh-model/provider/save"


def _save_body(base_url, key="sk-unit-000000000001"):
    return {"name": "myproxy", "api": "openai-completions", "baseURL": base_url,
            "key": key, "mode": "create"}


def _forwarded():
    """假网关收到的 /v1/provider/save 调用（管理台转发没转发，看这里）。"""
    return [call for call in _FakeGateway.calls if call[1] == "/v1/provider/save"]


_T = ("该地址指向内网，出于安全被拒绝。本机地址（127.0.0.1、localhost、[::1]）可以直接用；"
      "若你确实在内网自建网关，请在 ~/.claude-tgbot/hub.env 加一行 HUB_ALLOW_PRIVATE_BASE_URL=1 后重试。")
_LAN = "http://192.168.1.10:8000/v1"


def _no_dns(host):
    raise AssertionError("不该为 %r 发 DNS" % host)


def _hub_env(tmp_path, monkeypatch, line=None):
    """hub.env 指到本用例 tmp_path 下的临时文件（不读机主真实配置）；line 为 None 时不建文件。"""
    path = tmp_path / "unit-hub.env"
    monkeypatch.setenv("HUB_ENV_FILE", str(path))
    if line is not None:
        path.write_text(line + "\n", encoding="utf-8")
    return path


def test_保存供应商_内网地址在管理台侧就被拒且不转发给网关(gateway, monkeypatch, tmp_path):
    """新页面这条保存路径复用老路径（POST /hub/api/provider）的 SSRF 尺子，本机三名之外照拒。

    老路径走 provider_model._check_base_url，内网、回环、链路本地、保留网段一律拒；新路径只多放行
    127.0.0.1、localhost、[::1] 三个字面名。这里钉住 169.254.169.254 与 127/8 里白名单之外的回环。
    被拒就不能转发：转发就等于让持密钥的网关去打内网。答复是固定文案 T。
    """
    from moments import provider_model
    monkeypatch.setattr(provider_model, "resolve_host", lambda host: [])   # 单测不联网
    monkeypatch.delenv("HUB_ALLOW_PRIVATE_BASE_URL", raising=False)
    _hub_env(tmp_path, monkeypatch)
    c = _hub_client()
    for url in ("https://169.254.169.254/latest/meta-data", "http://10.1.2.3/v1",
                "http://192.168.0.1/v1", "http://198.18.0.1/v1", "http://127.0.0.2:8320",
                "http://0.0.0.0:8320", "http://[::ffff:127.0.0.1]:8320"):
        r = c.post(_SAVE_PROVIDER, json=_save_body(url))
        assert r.status_code == 400, "%s 应被拒，实得 %s" % (url, r.status_code)
        j = r.get_json()
        assert j == {"ok": False, "error": "bad_url", "text": _T}, "%s 实得 %s" % (url, j)
    assert _forwarded() == [], "被拒的地址一个都不该转发给网关"


def test_保存供应商_本机名变体localhost点_不算本机_解析到回环照拒(gateway, monkeypatch, tmp_path):
    """只认字面三名：带点的 localhost. 是域名，走 DNS 分支，解析出回环就拒（替身固定解析结果）。"""
    from moments import provider_model
    monkeypatch.setattr(provider_model, "resolve_host", lambda host: ["127.0.0.1"])
    monkeypatch.delenv("HUB_ALLOW_PRIVATE_BASE_URL", raising=False)
    _hub_env(tmp_path, monkeypatch)
    r = _hub_client().post(_SAVE_PROVIDER, json=_save_body("http://localhost.:8320"))
    assert (r.status_code, r.get_json()) == (400, {"ok": False, "error": "bad_url", "text": _T})
    assert _forwarded() == []


def test_保存供应商_本机名变体127点1_不算本机_按WHATWG换算成回环照拒且不发DNS(
        gateway, monkeypatch, tmp_path):
    """127.1 不是字面三名；按 WHATWG 规则它就是 127.0.0.1 字面量，不经解析器直接拒。"""
    from moments import provider_model
    monkeypatch.setattr(provider_model, "resolve_host", _no_dns)
    monkeypatch.delenv("HUB_ALLOW_PRIVATE_BASE_URL", raising=False)
    _hub_env(tmp_path, monkeypatch)
    r = _hub_client().post(_SAVE_PROVIDER, json=_save_body("http://127.1:8320"))
    assert (r.status_code, r.get_json()) == (400, {"ok": False, "error": "bad_url", "text": _T})
    assert _forwarded() == []


@pytest.mark.parametrize("url", ["http://127.0.0.1:8320", "http://localhost:8320/v1",
                                 "http://[::1]:8320", "https://127.0.0.1:8443/anthropic",
                                 "http://LocalHost:8320", "http://127.0.0.1:8320/a%20b"])
def test_保存供应商_本机三名放行_转发一次且不发DNS(gateway, monkeypatch, tmp_path, url):
    from moments import provider_model
    monkeypatch.setattr(provider_model, "resolve_host", _no_dns)
    monkeypatch.delenv("HUB_ALLOW_PRIVATE_BASE_URL", raising=False)
    _hub_env(tmp_path, monkeypatch)
    _hub_client().post(_SAVE_PROVIDER, json=_save_body(url))
    assert len(_forwarded()) == 1, "%s 该转发一次，实得 %s" % (url, _FakeGateway.calls)


@pytest.mark.parametrize("url", ["ftp://127.0.0.1:8320", "http://localhost:99999", "http://[::1]x:1"])
def test_保存供应商_本机地址也要过结构检查_400且不转发(gateway, monkeypatch, tmp_path, url):
    """本机放行不跳过真实 _check_base_url 的结构检查：非 http(s)、端口越界、方括号后跟杂字符。"""
    from moments import provider_model
    monkeypatch.setattr(provider_model, "resolve_host", _no_dns)
    monkeypatch.delenv("HUB_ALLOW_PRIVATE_BASE_URL", raising=False)
    _hub_env(tmp_path, monkeypatch)
    r = _hub_client().post(_SAVE_PROVIDER, json=_save_body(url))
    j = r.get_json()
    assert r.status_code == 400 and j["error"] == "bad_url", "%s 实得 %s %s" % (url, r.status_code, j)
    assert j["text"] and j["text"] != _T, "结构错不该答内网文案：%s" % j
    assert _forwarded() == []


def test_保存供应商_主机名含百分号转义_400不转发(gateway, monkeypatch, tmp_path):
    """192%2E168.1.1 这里认不出是 IP，网关却解码成 192.168.1.1：主机部分有 % 一律拒。"""
    from moments import provider_model
    monkeypatch.setattr(provider_model, "resolve_host", _no_dns)
    monkeypatch.delenv("HUB_ALLOW_PRIVATE_BASE_URL", raising=False)
    _hub_env(tmp_path, monkeypatch, "HUB_ALLOW_PRIVATE_BASE_URL=1")    # 逃生门开着也拒
    r = _hub_client().post(_SAVE_PROVIDER, json=_save_body("https://192%2E168.1.1/v1"))
    assert (r.status_code, r.get_json()) == (
        400, {"ok": False, "error": "bad_url", "text": "接口地址的主机名里不能有 % 转义"})
    assert _forwarded() == []


def test_保存供应商_公网地址放行_转发给网关(gateway, monkeypatch, tmp_path):
    """另一侧：公网地址照旧放行（解析不出按放行处理，这是老尺子的既有口径）。"""
    from moments import provider_model
    monkeypatch.setattr(provider_model, "resolve_host", lambda host: [])
    monkeypatch.delenv("HUB_ALLOW_PRIVATE_BASE_URL", raising=False)
    _hub_env(tmp_path, monkeypatch)
    c = _hub_client()
    c.post(_SAVE_PROVIDER, json=_save_body("https://api.example.com/v1"))
    assert _forwarded(), "公网地址该转发给网关，实得 %s" % _FakeGateway.calls


def test_保存供应商_逃生门开着时内网地址放行_转发给网关(gateway, monkeypatch, tmp_path):
    """HUB_ALLOW_PRIVATE_BASE_URL=1 是逃生门（真在内网自建网关的用户）；进程环境设了就生效。"""
    _hub_env(tmp_path, monkeypatch)
    monkeypatch.setenv("HUB_ALLOW_PRIVATE_BASE_URL", "1")
    c = _hub_client()
    c.post(_SAVE_PROVIDER, json=_save_body(_LAN))
    assert _forwarded(), "开了逃生门就该转发，实得 %s" % _FakeGateway.calls


@pytest.mark.parametrize("env_value, file_line, forwarded", [
    pytest.param(None, "HUB_ALLOW_PRIVATE_BASE_URL=1", True, id="hub.env=1"),
    pytest.param(None, "HUB_ALLOW_PRIVATE_BASE_URL=0", False, id="hub.env=0"),
    pytest.param("0", "HUB_ALLOW_PRIVATE_BASE_URL=1", False, id="进程0压过hub.env1"),
    pytest.param("", "HUB_ALLOW_PRIVATE_BASE_URL=1", True, id="进程空串回落hub.env1"),
])
def test_保存供应商_逃生门读法_进程环境非空优先_其次hub_env(
        gateway, monkeypatch, tmp_path, env_value, file_line, forwarded):
    from moments import provider_model
    monkeypatch.setattr(provider_model, "resolve_host", _no_dns)
    _hub_env(tmp_path, monkeypatch, file_line)
    if env_value is None:
        monkeypatch.delenv("HUB_ALLOW_PRIVATE_BASE_URL", raising=False)
    else:
        monkeypatch.setenv("HUB_ALLOW_PRIVATE_BASE_URL", env_value)
    r = _hub_client().post(_SAVE_PROVIDER, json=_save_body(_LAN))
    if forwarded:
        assert len(_forwarded()) == 1, "实得 %s %s" % (r.status_code, r.get_json())
    else:
        assert (r.status_code, r.get_json()) == (400, {"ok": False, "error": "bad_url", "text": _T})
        assert _forwarded() == []


def test_保存供应商_逃生门每次现读_写入hub_env后不重建即生效(gateway, monkeypatch, tmp_path):
    monkeypatch.delenv("HUB_ALLOW_PRIVATE_BASE_URL", raising=False)
    path = _hub_env(tmp_path, monkeypatch)
    c = _hub_client()
    r = c.post(_SAVE_PROVIDER, json=_save_body(_LAN))
    assert r.status_code == 400 and _forwarded() == []
    path.write_text("HUB_ALLOW_PRIVATE_BASE_URL=1\n", encoding="utf-8")
    c.post(_SAVE_PROVIDER, json=_save_body(_LAN))
    assert len(_forwarded()) == 1, _FakeGateway.calls


def test_保存供应商_网关客户端的本地错误翻成写端点JSON形状(gateway, monkeypatch):
    """非网络异常（响应体不是 JSON、读不到 state 文件之类）也要是 {"ok","error","text"}。

    冒泡出去会变成框架级 500，没有 text 可显示，页面只能报"失败"。
    """
    def boom(ch, body):
        raise ValueError("boom")               # 本地错误：不是 URLError，也不是超时或中断
    monkeypatch.setattr(gateway_client, "provider_save", boom)
    c = _hub_client()
    r = c.post(_SAVE_PROVIDER, json=_save_body("https://api.example.com/v1"))
    assert r.status_code == 500, "实得 %s" % r.status_code
    j = r.get_json() or {}
    assert j.get("ok") is False and j.get("error") == "internal" and j.get("text"), "实得 %s" % j


def test_管理台换新系统bot的模型(gateway):
    c = _hub_client()
    page = c.get("/hub/dsh-model").get_data(as_text=True)
    assert 'href="/hub/dsh-model"' in page and page.count('class="chip on"') == 1
    bots = c.get("/hub/api/dsh-model").get_json()["bots"]
    assert [b["id"] for b in bots] == ["bot5"]                # 旧系统的 bot 不出现
    assert bots[0]["name"] == "五号" and bots[0]["current"]["model"] == "deepseek-flash"
    r = c.post("/hub/api/dsh-model/bot5", json={"spec": "deepseek-official/deepseek-v4-pro"})
    assert r.status_code == 200 and r.get_json()["current"]["model"] == "deepseek-v4-pro"
    r = c.post("/hub/api/dsh-model/bot5", json={"spec": "nope"})
    assert r.status_code == 400 and "没有 nope" in r.get_json()["text"]
    assert c.post("/hub/api/dsh-model/bot1", json={"spec": "x"}).status_code == 404
    assert c.post("/hub/api/dsh-model/bot5", json=["x"]).status_code == 400
    assert c.post("/hub/api/dsh-model/..%2Fx", json={"spec": "x"}).status_code in (400, 404)


def test_查别的bot的朋友圈不列它的私密圈(tmp_path):
    env = {**os.environ, "BOTLIFE_STATE_DB": str(tmp_path / "state.db"), "TELEGRAM_WORKER_BOT": "bot3", "PYTHONIOENCODING": "utf-8"}
    seed = ("import db, time; db.init(); now=int(time.time());"
            "db.insert_moment('bot3', now-60, '公开的圈', '', {}, 'daily');"
            "db.insert_moment('bot3', now-30, '私密的圈', '', {}, 'daily', 'private')")
    subprocess.run([sys.executable, "-c", seed], cwd=ROOT, env=env, check=True)
    script = str(ROOT / "scripts" / "recent_moments.py")
    other = subprocess.run([sys.executable, script, "bot3"], cwd=ROOT, env=env, capture_output=True, text=True, encoding="utf-8").stdout
    assert "公开的圈" in other and "私密的圈" not in other
    own = subprocess.run([sys.executable, script, "self"], cwd=ROOT, env=env, capture_output=True, text=True, encoding="utf-8").stdout
    assert "私密的圈" in own
    assert not (ROOT / "state.db").exists() or "私密的圈" not in (ROOT / "state.db").read_bytes().decode("utf-8", "ignore")


def test_新系统的bot用旧名字也能找到配置(tmp_path, monkeypatch):
    """朋友圈、画风里记的是旧名字：网关跑朋友圈脚本时用旧名字，脚本要能找到新系统的配置"""
    import config_loader
    old = tmp_path / "oldcfg" / "chen.yml"
    old.parent.mkdir()
    old.write_text("id: chen\nchat_id: '1'\nbot_channel_path: /old/channel\n", encoding="utf-8")
    cfgs = tmp_path / "configs"
    cfgs.mkdir()
    (cfgs / "bot5.yml").write_text(f"id: bot5\nbot_channel_path: /new/channel\nlife_config: {json.dumps(str(old))}\n", encoding="utf-8")
    monkeypatch.setenv("HUB_CONFIGS_DIR", str(cfgs))
    cfg = config_loader.load_bot("chen")
    assert cfg["bot_channel_path"] == "/new/channel" and cfg["chat_id"] == "1"
    assert cfg["_life_id"] == "chen"                          # 朋友圈网页按这个名字找头像、认"自己的评论"
    assert config_loader.load_bot("bot5")["bot_channel_path"] == "/new/channel"
    with pytest.raises(FileNotFoundError):
        config_loader.load_bot("nobody")
