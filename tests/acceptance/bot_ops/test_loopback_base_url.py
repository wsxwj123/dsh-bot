# -*- coding: utf-8 -*-
"""loopback-base-url 验收用例（黑盒）。

唯一需求来源：`.devflow/loopback-base-url-接口.md`。只经对外入口调用：
- 新路径 `POST /hub/api/dsh-model/provider/save`（请求体 `baseURL`）；
- 旧路径 `POST /hub/api/provider`（请求体 `base_url`，第 20 条）。

网关用本机假件（StubGateway）扮演：被拒的地址一条请求都不该落到它身上。
hub.env 一律是 `HUB_ENV_FILE` 指向的 tmp_path 下临时文件（web_client 夹具设置），
逃生门相关用例先清掉进程环境里的 `HUB_ALLOW_PRIVATE_BASE_URL`。
"""
import os
from pathlib import Path

import pytest

SAVE = "/hub/api/dsh-model/provider/save"
GW_SAVE = "/v1/provider/save"
OLD_PROVIDER = "/hub/api/provider"
ESCAPE = "HUB_ALLOW_PRIVATE_BASE_URL"

#: 内网判定不通过时的固定文案 T
T = ("该地址指向内网，出于安全被拒绝。本机地址（127.0.0.1、localhost、[::1]）可以直接用；"
     "若你确实在内网自建网关，请在 ~/.claude-tgbot/hub.env 加一行 "
     "HUB_ALLOW_PRIVATE_BASE_URL=1 后重试。")
PRIVATE = {"ok": False, "error": "bad_url", "text": T}
BAD_CHARS = {"ok": False, "error": "bad_url", "text": "接口地址里不能有反斜杠、@ 或空白字符"}
BAD_PERCENT = {"ok": False, "error": "bad_url", "text": "接口地址的主机名里不能有 % 转义"}

SAVE_OK = {"ok": True, "kind": "created", "name": "myproxy", "count": 3, "reason": None,
           "text": "已添加供应商「myproxy」，拉到 3 个模型。", "epoch_changed": False}

LAN = "http://192.168.1.10:8000/v1"


def _body(base_url, **over):
    body = {"name": "myproxy", "api": "openai-completions", "baseURL": base_url,
            "key": "sk-test-000000000000", "mode": "create"}
    body.update(over)
    return body


@pytest.fixture
def gw(web_client, gw_bot, gw_stub):
    """有一只在跑的新系统 bot，网关是假件；放行的保存请求会落到这里。"""
    gw_bot(port=gw_stub.port)
    gw_stub.on(GW_SAVE, 200, SAVE_OK)
    return gw_stub


@pytest.fixture
def hub_env(web_client, tmp_path, monkeypatch):
    """临时 hub.env（HUB_ENV_FILE 指向 tmp_path 下）；同时清掉进程环境里的逃生门变量。"""
    monkeypatch.delenv(ESCAPE, raising=False)
    p = Path(os.environ["HUB_ENV_FILE"])
    assert str(p.resolve()).startswith(str(tmp_path.resolve())), \
        "HUB_ENV_FILE 没指向 tmp_path：%s" % p

    def _write(line):
        p.write_text(line + "\n", encoding="utf-8")
        return p
    _write.path = p
    return _write


def _post(client, url, **over):
    return client.post(SAVE, json=_body(url, **over))


def _assert_forwarded(r, gw):
    assert r.status_code == 200, (r.status_code, r.get_json())
    assert r.get_json() == SAVE_OK, r.get_json()
    assert len(gw.hits(GW_SAVE)) == 1, gw.requests


def _assert_rejected(r, gw, expected):
    assert r.status_code == 400, (r.status_code, r.get_json())
    assert r.get_json() == expected, r.get_json()
    assert gw.requests == [], ("被拒的地址还是转发给了网关", gw.requests)


def _assert_structure_rejected(r, gw):
    assert r.status_code == 400, (r.status_code, r.get_json())
    body = r.get_json()
    assert body["error"] == "bad_url", body
    assert isinstance(body.get("text"), str) and body["text"].strip(), body
    assert body["text"] != T, ("结构不合法却答了内网文案", body)
    assert gw.requests == [], gw.requests


# ------------------------------------------------------------ 本机地址放行（1-5、22）

def test_01_本机127地址_转发一次且透传网关200答复(web_client, gw):
    body = _body("http://127.0.0.1:8320")
    r = web_client.post(SAVE, json=body)
    assert r.status_code == 200, (r.status_code, r.get_json())
    assert r.get_json() == SAVE_OK, r.get_json()
    hits = gw.hits(GW_SAVE)
    assert len(hits) == 1, gw.requests
    assert hits[0]["body"] == body, hits[0]["body"]


def test_02_localhost带路径_转发(web_client, gw):
    _assert_forwarded(_post(web_client, "http://localhost:8320/v1"), gw)


def test_03_IPv6回环方括号写法_转发(web_client, gw):
    _assert_forwarded(_post(web_client, "http://[::1]:8320"), gw)


def test_04_https本机地址带端口与路径_转发(web_client, gw):
    _assert_forwarded(_post(web_client, "https://127.0.0.1:8443/anthropic"), gw)


def test_05_localhost大小写混写_转发(web_client, gw):
    _assert_forwarded(_post(web_client, "http://LocalHost:8320"), gw)


def test_22_本机地址路径里有百分号转义_转发(web_client, gw):
    _assert_forwarded(_post(web_client, "http://127.0.0.1:8320/a%20b"), gw)


# ------------------------------------------------------------ 非本机内网仍拒（6-8、10、18）

def test_06_127点0点0点2不是本机白名单_400内网文案零转发(web_client, gw):
    _assert_rejected(_post(web_client, "http://127.0.0.2:8320"), gw, PRIVATE)


def test_07_0点0点0点0_400内网文案零转发(web_client, gw):
    _assert_rejected(_post(web_client, "http://0.0.0.0:8320"), gw, PRIVATE)


def test_08_简写127点1_400内网文案零转发(web_client, gw):
    _assert_rejected(_post(web_client, "http://127.1:8320"), gw, PRIVATE)


@pytest.mark.parametrize("url", [
    pytest.param("http://192.168.1.10:8000/v1", id="192.168"),
    pytest.param("http://10.0.0.5/v1", id="10.x"),
    pytest.param("http://169.254.169.254/latest", id="metadata-169.254"),
    pytest.param("http://198.18.0.1/v1", id="198.18"),
])
def test_10_其他内网地址_400内网文案零转发(web_client, gw, url):
    _assert_rejected(_post(web_client, url), gw, PRIVATE)


def test_18_被拒答复正文不含提交的地址(web_client, gw):
    r = _post(web_client, LAN)
    assert r.status_code == 400, (r.status_code, r.get_json())
    assert "192.168.1.10" not in r.get_data(as_text=True), r.get_data(as_text=True)


# ------------------------------------------------------------ 字符预检（11、12、21）

def test_11_本机地址带userinfo的at_400反斜杠at空白文案零转发(web_client, gw):
    _assert_rejected(_post(web_client, "http://user@127.0.0.1:8320"), gw, BAD_CHARS)


def test_12_反斜杠加at绕过写法_400反斜杠at空白文案零转发(web_client, gw):
    _assert_rejected(_post(web_client, "http://127.0.0.1:8317\\@example.com/.."), gw, BAD_CHARS)


def test_21_主机名含百分号转义_400百分号文案零转发(web_client, gw):
    _assert_rejected(_post(web_client, "https://192%2E168.1.1/v1"), gw, BAD_PERCENT)


def test_错误契约_同时含at与主机名百分号_先报反斜杠at空白文案(web_client, gw):
    """错误契约：% 检查排在反斜杠/@/空白检查之后。"""
    _assert_rejected(_post(web_client, "http://u@192%2E168.1.1/v1"), gw, BAD_CHARS)


# ------------------------------------------------------------ 结构不合法（23-25）

def test_23_ftp协议的本机地址_400bad_url非内网文案零转发(web_client, gw):
    _assert_structure_rejected(_post(web_client, "ftp://127.0.0.1:8320"), gw)


def test_24_localhost端口越界_400bad_url零转发(web_client, gw):
    _assert_structure_rejected(_post(web_client, "http://localhost:99999"), gw)


def test_25_IPv6方括号后跟杂字符_400bad_url零转发(web_client, gw):
    _assert_structure_rejected(_post(web_client, "http://[::1]x:1"), gw)


# ------------------------------------------------------------ 校验先后（错误契约末条）

@pytest.mark.parametrize("over", [
    pytest.param({"name": "bad.name"}, id="bad-name"),
    pytest.param({"mode": "delete"}, id="bad-mode"),
])
def test_错误契约_名字或mode不合法_先于地址判定(web_client, gw, over):
    r = _post(web_client, LAN, **over)
    assert r.status_code == 400, (r.status_code, r.get_json())
    assert r.get_json()["error"] != "bad_url", ("先答了地址的错", r.get_json())
    assert gw.requests == [], gw.requests


# ------------------------------------------------------------ 回归（13、19、20）

def test_13_公网https地址_照常转发(web_client, gw):
    _assert_forwarded(_post(web_client, "https://api.example.com/v1"), gw)


def test_19_没有网关时_本机地址与公网地址答复相同且不是bad_url(web_client):
    r_pub = _post(web_client, "https://api.example.com/v1")
    r_loc = _post(web_client, "http://127.0.0.1:8320")
    assert (r_loc.status_code, r_loc.get_json()) == (r_pub.status_code, r_pub.get_json()), \
        ((r_loc.status_code, r_loc.get_json()), (r_pub.status_code, r_pub.get_json()))
    assert not (r_loc.status_code == 400
                and (r_loc.get_json() or {}).get("error") == "bad_url"), r_loc.get_json()


def test_20_旧路径provider提交本机地址_逃生门关_仍400_bad_base_url_private(web_client, hub_env):
    assert not hub_env.path.exists()
    r = web_client.post(OLD_PROVIDER, json={
        "label": "Local", "kind": "openai", "base_url": "http://127.0.0.1:8317/v1",
        "api_key": "sk-test-000000000000", "upstream_model": "deepseek-v4-flash",
        "model_alias": "claude-sonnet-4-5-20250929"})
    assert r.status_code == 400, (r.status_code, r.get_data(as_text=True)[:400])
    assert r.get_json()["error"] == "bad_base_url_private", r.get_json()


# ------------------------------------------------------------ 逃生门（14-17、26、27）

def test_14_进程环境逃生门为1_内网地址转发(web_client, gw, hub_env, monkeypatch):
    monkeypatch.setenv(ESCAPE, "1")
    _assert_forwarded(_post(web_client, LAN), gw)


def test_15_进程环境无变量_hub_env为1_内网地址转发(web_client, gw, hub_env):
    hub_env("%s=1" % ESCAPE)
    _assert_forwarded(_post(web_client, LAN), gw)


def test_16_hub_env为0_内网地址400内网文案零转发(web_client, gw, hub_env):
    hub_env("%s=0" % ESCAPE)
    _assert_rejected(_post(web_client, LAN), gw, PRIVATE)


def test_17_同一应用实例_后写入hub_env_下次请求即转发(web_client, gw, hub_env):
    assert not hub_env.path.exists()
    first = _post(web_client, LAN)
    _assert_rejected(first, gw, PRIVATE)
    hub_env("%s=1" % ESCAPE)
    _assert_forwarded(_post(web_client, LAN), gw)


def test_26_进程环境为0优先于hub_env为1_400内网文案零转发(web_client, gw, hub_env, monkeypatch):
    hub_env("%s=1" % ESCAPE)
    monkeypatch.setenv(ESCAPE, "0")
    _assert_rejected(_post(web_client, LAN), gw, PRIVATE)


def test_27_进程环境为空串_回落hub_env为1_内网地址转发(web_client, gw, hub_env, monkeypatch):
    hub_env("%s=1" % ESCAPE)
    monkeypatch.setenv(ESCAPE, "")
    _assert_forwarded(_post(web_client, LAN), gw)
