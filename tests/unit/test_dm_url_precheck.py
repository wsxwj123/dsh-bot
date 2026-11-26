# -*- coding: utf-8 -*-
"""模型页保存供应商时的地址预检的白盒单测（INTERFACE-新系统bot运维 §11e，第 8 稿）。

管理台与网关各用各的规则拆地址：`http://127.0.0.1:8317\\@example.com/..` 管理台认出的
主机是 example.com，网关认出的是 127.0.0.1。所以在内网判定之前先看这串地址本身：含
反斜杠、`@`、任何空白字符、控制字符（U+0000 到 U+001F、U+007F）就回 400 `bad_url` 加
固定文案，不往下判。

直接调 `hub_routes._dm_check_base_url`。内网判定那个函数换成记账的替身：被拦的地址一次
都不许走到它；放行的地址原样交给它（不发一次真 DNS）。
"""
import pytest
from flask import Flask

from moments import hub_routes, provider_model

TEXT = "接口地址里不能有反斜杠、@ 或空白字符"


@pytest.fixture
def check(monkeypatch):
    """返回 (调预检的函数, 走到内网判定的地址清单)。"""
    reached = []
    allows = []                     # 每次走到内网判定时带的 allow_private，对齐 reached

    def _recorder(raw, allow_private=False, resolve=None):
        reached.append(raw)
        allows.append(allow_private)
        return raw
    monkeypatch.setattr(provider_model, "_check_base_url", _recorder)
    app = Flask(__name__)

    def run(raw):
        with app.app_context():
            out = hub_routes._dm_check_base_url(raw)
            return None if out is None else (out[1], out[0].get_json())
    run.allows = allows
    return run, reached


BAD = [
    pytest.param("http://127.0.0.1:8317\\@example.com/..", id="backslash-at-bypass"),
    pytest.param("https://user:pass@api.example.com", id="userinfo"),
    pytest.param("https://api.example.com\\v1", id="backslash"),
    pytest.param("https://api.example.com/v1@x", id="at-in-path"),
    pytest.param("https://api.example.com/v1?to=a@b", id="at-in-query"),
    pytest.param(" https://api.example.com/v1", id="leading-space"),
    pytest.param("https://api.example.com/v1 ", id="trailing-space"),
    pytest.param("https://api.exa\tmple.com", id="tab"),
    pytest.param("https://api.example.com/v1\n", id="trailing-newline"),
    pytest.param("https://api.example.com/\r\nv1", id="crlf"),
    pytest.param("https://api.example.com/v1\u3000", id="ideographic-space"),
    pytest.param("https://api.example.com/v1\u00a0", id="no-break-space"),
    pytest.param("https://api.example.com/v1\u2028", id="line-separator"),
    pytest.param("https://api.example.com/v1\u0085", id="next-line"),
    pytest.param("https://api.example.com/\u0000v1", id="U+0000"),
    pytest.param("https://api.example.com/\u0001v1", id="U+0001"),
    pytest.param("https://api.example.com/\u001fv1", id="U+001F"),
    pytest.param("https://api.example.com/\u007fv1", id="U+007F"),
    pytest.param("@", id="only-at"),
    pytest.param(" ", id="only-space"),
]


@pytest.mark.parametrize("url", BAD)
def test_带禁用字符的地址_400_bad_url与固定文案(check, url):
    run, _ = check
    assert run(url) == (400, {"ok": False, "error": "bad_url", "text": TEXT})


@pytest.mark.parametrize("url", BAD)
def test_带禁用字符的地址_不走到内网判定(check, url):
    run, reached = check
    run(url)
    assert reached == [], "被拦的地址还是进了内网判定：%r" % reached


@pytest.mark.parametrize("url", ["https://api.example.com/v1", "http://[2606:4700::1]:8080/v1",
                                 "https://api.example.com/v1?x=1&y=%40", "https://例子.example.com",
                                 "https://api.example.com/a%20b"])
def test_正常地址_放行并原样交给内网判定(check, url):
    run, reached = check
    assert run(url) is None
    assert reached == [url]


@pytest.mark.parametrize("raw", [None, 123, ["https://a.example.com"], ""])
def test_不是字符串或是空串_预检不拦_交给内网判定去报(check, raw):
    """预检只看「这串地址里有没有那几类字符」；缺省、类型不对的照旧由下一步判。"""
    run, reached = check
    assert run(raw) is None
    assert reached == [raw]


def test_答复里不带回那串地址(check):
    run, _ = check
    code, body = run("https://user:s3cret-pass@api.example.com")
    assert code == 400 and "s3cret-pass" not in repr(body)


def test_旧系统供应商页共用的那个判定函数没有跟着变():
    """只加在模型页这条路径上：带账号的地址在那个函数里照旧按主机判（不发 DNS）。"""
    url = "https://user:pass@93.184.216.34/v1"
    assert provider_model._check_base_url(url, resolve=lambda _h: []) == url


# ---------------------------------------------------------------- 本机放行与逃生门（loopback-base-url）

T = hub_routes._DM_PRIVATE_BASE_URL_TEXT


@pytest.mark.parametrize("url", ["http://127.0.0.1:8320", "http://localhost", "http://[::1]:8320/v1",
                                 "HTTPS://LOCALHOST:8443/x", "http://localhost:99999"])
def test_本机三名_带allow_private为真交给判定(check, url):
    """本机不是直接放行：仍调同一个判定函数（结构检查在里面），只是开内网门。"""
    run, reached = check
    assert run(url) is None
    assert reached == [url] and run.allows == [True]


@pytest.mark.parametrize("url", ["http://192.168.1.10", "http://127.1:8320", "http://localhost.:8320",
                                 "http://[::ffff:127.0.0.1]:8320", "http://localhost:", "http://x.localhost",
                                 # U+017F 长 s：Unicode 大小写折叠会把它当 s，本机判定只认 ASCII 字面
                                 "http://localhoſt:8320"])
def test_非本机字面名_无逃生门时allow_private为假(check, monkeypatch, tmp_path, url):
    monkeypatch.delenv("HUB_ALLOW_PRIVATE_BASE_URL", raising=False)
    monkeypatch.setenv("HUB_ENV_FILE", str(tmp_path / "absent-hub.env"))
    run, reached = check
    assert run(url) is None
    assert reached == [url] and run.allows == [False]


def test_逃生门在hub_env里为1_allow_private为真(check, monkeypatch, tmp_path):
    env = tmp_path / "hub.env"
    env.write_text("HUB_ALLOW_PRIVATE_BASE_URL=1\n", encoding="utf-8")
    monkeypatch.delenv("HUB_ALLOW_PRIVATE_BASE_URL", raising=False)
    monkeypatch.setenv("HUB_ENV_FILE", str(env))
    run, _ = check
    assert run("http://192.168.1.10") is None and run.allows == [True]


@pytest.mark.parametrize("url", ["http://[::1]x:1", "http://x[::1]:80", "http://[::1]]:80",
                                 "http://[::1]:80[", "https://192%2E168.1.1/v1", "http://127.0.0.1%3A8320"])
def test_主机部分含百分号或方括号写法不对_不走到判定(check, url):
    run, reached = check
    code, body = run(url)
    assert code == 400 and body["error"] == "bad_url" and body["text"] != T
    assert reached == []


def test_内网拒绝换成新文案_结构原因透传原文(monkeypatch):
    app = Flask(__name__)

    def private(raw, allow_private=False, resolve=None):
        raise provider_model.HubError(400, "bad_base_url_private", provider_model._PRIVATE_BASE_URL_TEXT)

    def structural(raw, allow_private=False, resolve=None):
        raise provider_model.HubError(400, "bad_base_url", "X")
    with app.app_context():
        monkeypatch.setattr(provider_model, "_check_base_url", private)
        out = hub_routes._dm_check_base_url("http://192.168.1.10")
        assert (out[1], out[0].get_json()) == (400, {"ok": False, "error": "bad_url", "text": T})
        monkeypatch.setattr(provider_model, "_check_base_url", structural)
        out = hub_routes._dm_check_base_url("http://192.168.1.10")
        assert (out[1], out[0].get_json()) == (400, {"ok": False, "error": "bad_url", "text": "X"})


def test_方括号不配对_不抛异常_交给判定去报(check):
    run, reached = check
    assert run("http://[::1") is None
    assert reached == ["http://[::1"]
