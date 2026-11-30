# -*- coding: utf-8 -*-
"""whatwg-ipv4-host 验收用例（黑盒，入口 1）。

唯一需求来源：`.devflow/whatwg-ipv4-host-接口.md`。只经对外入口
`POST /hub/api/dsh-model/provider/save`（请求体 `baseURL`）调用；网关是本机假件
（StubGateway），「零转发」= 假网关一条请求都没收到。

测试硬约束：
- hub.env 由 web_client 夹具经 `HUB_ENV_FILE` 指向 tmp_path 下临时文件；
- 逃生门用例先清掉进程环境里的 `HUB_ALLOW_PRIVATE_BASE_URL`；
- 不依赖本机真实 DNS：本模块把标准库解析函数换成「任何非 IP 字面量、非 localhost 的
  名字一律解析成公网 8.8.8.8」。被拒用例在这种解析器下仍须被拒，才证明判定不经解析器；
  IP 字面量与 localhost 照走真实实现，保证连本机假网关不受影响。
"""
import ipaddress
import os
import socket
from pathlib import Path

import pytest

SAVE = "/hub/api/dsh-model/provider/save"
GW_SAVE = "/v1/provider/save"
ESCAPE = "HUB_ALLOW_PRIVATE_BASE_URL"

#: 内网判定不通过时的固定文案 T（接口文件「入口」1）
T = ("该地址指向内网，出于安全被拒绝。本机地址（127.0.0.1、localhost、[::1]）可以直接用；"
     "若你确实在内网自建网关，请在 ~/.claude-tgbot/hub.env 加一行 "
     "HUB_ALLOW_PRIVATE_BASE_URL=1 后重试。")
PRIVATE = {"ok": False, "error": "bad_url", "text": T}

SAVE_OK = {"ok": True, "kind": "created", "name": "myproxy", "count": 3, "reason": None,
           "text": "已添加供应商「myproxy」，拉到 3 个模型。", "epoch_changed": False}

PUBLIC_IP = "8.8.8.8"


# ------------------------------------------------------------ 夹具

def _is_ip_literal(host):
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


@pytest.fixture(autouse=True)
def public_resolver(monkeypatch):
    """所有名字（IP 字面量与 localhost 除外）都解析成公网地址：判定若偷偷走解析器，
    被拒用例会因此放行而失败。"""
    real_gai = socket.getaddrinfo
    real_ghn = socket.gethostbyname
    real_ghn_ex = socket.gethostbyname_ex

    def _passthrough(host):
        if host is None:
            return True
        h = host.decode() if isinstance(host, bytes) else str(host)
        return h.lower() == "localhost" or _is_ip_literal(h)

    def gai(host, port, *a, **kw):
        if _passthrough(host):
            return real_gai(host, port, *a, **kw)
        try:
            p = int(port or 0)
        except (TypeError, ValueError):
            p = 0
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (PUBLIC_IP, p))]

    def ghn(host):
        return real_ghn(host) if _passthrough(host) else PUBLIC_IP

    def ghn_ex(host):
        return real_ghn_ex(host) if _passthrough(host) else (host, [], [PUBLIC_IP])

    monkeypatch.setattr(socket, "getaddrinfo", gai)
    monkeypatch.setattr(socket, "gethostbyname", ghn)
    monkeypatch.setattr(socket, "gethostbyname_ex", ghn_ex)


@pytest.fixture
def gw(web_client, gw_bot, gw_stub):
    """有一只在跑的新系统 bot，网关是假件；放行的保存请求会落到这里。"""
    gw_bot(port=gw_stub.port)
    gw_stub.on(GW_SAVE, 200, SAVE_OK)
    return gw_stub


@pytest.fixture
def no_escape(web_client, tmp_path, monkeypatch):
    """清掉进程环境里的逃生门变量，并确认 hub.env 指向 tmp_path 下且不存在。"""
    monkeypatch.delenv(ESCAPE, raising=False)
    p = Path(os.environ["HUB_ENV_FILE"])
    assert str(p.resolve()).startswith(str(tmp_path.resolve())), \
        "HUB_ENV_FILE 没指向 tmp_path：%s" % p
    assert not p.exists(), "hub.env 临时文件不该预先存在"
    return p


def _body(base_url):
    return {"name": "myproxy", "api": "openai-completions", "baseURL": base_url,
            "key": "sk-test-000000000000", "mode": "create"}


def _post(client, url):
    return client.post(SAVE, json=_body(url))


def _assert_private(client, gw, url):
    """被内网判定拒绝：400 + 确切的 {ok, error, text=T}，零转发。"""
    r = _post(client, url)
    assert r.status_code == 400, (url, r.status_code, r.get_json())
    assert r.get_json() == PRIVATE, (url, r.get_json())
    assert gw.requests == [], ("被拒的地址还是转发给了网关", url, gw.requests)


def _assert_bad_host(client, gw, url, host):
    """主机写法非法：400 bad_url，text 非空、不等于 T、不含提交的地址，零转发。"""
    r = _post(client, url)
    assert r.status_code == 400, (url, r.status_code, r.get_json())
    body = r.get_json()
    assert body["ok"] is False, body
    assert body["error"] == "bad_url", body
    text = body.get("text")
    assert isinstance(text, str) and text.strip(), body
    assert text != T, ("主机写法非法却答了内网文案", url, body)
    assert url not in text and host not in text, ("答复文案里回显了提交的地址", body)
    assert gw.requests == [], ("被拒的地址还是转发给了网关", url, gw.requests)


def _assert_forwarded(r, gw, n=1):
    assert r.status_code == 200, (r.status_code, r.get_json())
    assert r.get_json() == SAVE_OK, r.get_json()
    assert len(gw.hits(GW_SAVE)) == n, gw.requests


# ------------------------------------------------------------ 能换算成 IPv4 且属内网：拒（1-11、15）

def test_01_192点168点1点1末尾带点_400内网文案零转发(web_client, gw):
    _assert_private(web_client, gw, "https://192.168.1.1./v1")


def test_02_10点0点0点5末尾带点_400内网文案零转发(web_client, gw):
    _assert_private(web_client, gw, "https://10.0.0.5./v1")


def test_03_127点0点0点1末尾带点不算本机白名单_400内网文案零转发(web_client, gw):
    _assert_private(web_client, gw, "https://127.0.0.1./v1")


def test_04_十六进制段0x7f点1即127点0点0点1_400内网文案零转发(web_client, gw):
    _assert_private(web_client, gw, "https://0x7f.1/v1")


def test_05_单整数2130706433即127点0点0点1_400内网文案零转发(web_client, gw):
    _assert_private(web_client, gw, "https://2130706433/v1")


def test_06_单个十六进制0xc0a80101即192点168点1点1_400内网文案零转发(web_client, gw):
    _assert_private(web_client, gw, "https://0xc0a80101/v1")


def test_07_三段写法192点168点257即192点168点1点1_400内网文案零转发(web_client, gw):
    _assert_private(web_client, gw, "https://192.168.257/v1")


def test_08_八进制段0300点0250点1点1即192点168点1点1_400内网文案零转发(web_client, gw):
    _assert_private(web_client, gw, "https://0300.0250.1.1/v1")


def test_09_两段写法10点1即10点0点0点1_400内网文案零转发(web_client, gw):
    _assert_private(web_client, gw, "https://10.1/v1")


def test_10_云元数据169点254点169点254末尾带点_400内网文案零转发(web_client, gw):
    _assert_private(web_client, gw, "https://169.254.169.254./latest")


def test_11_十六进制首段0x0a点0点0点1即10点0点0点1_400内网文案零转发(web_client, gw):
    _assert_private(web_client, gw, "https://0x0a.0.0.1/v1")


def test_15_0x换算为0点0点0点0_400内网文案零转发(web_client, gw):
    _assert_private(web_client, gw, "https://0x/v1")


# ------------------------------------------------------------ 换算不了：主机写法非法（12-14）

def test_12_五段数字1点2点3点4点5_400_bad_url非内网文案零转发(web_client, gw):
    _assert_bad_host(web_client, gw, "https://1.2.3.4.5/v1", "1.2.3.4.5")


def test_13_每段越界256点256点256点256_400_bad_url非内网文案零转发(web_client, gw):
    _assert_bad_host(web_client, gw, "https://256.256.256.256/v1", "256.256.256.256")


def test_14_最后一段数字前一段字母foo点123_400_bad_url非内网文案零转发(web_client, gw):
    _assert_bad_host(web_client, gw, "https://foo.123/v1", "foo.123")


# ------------------------------------------------------------ 公网与正常域名：放行（16-21）

def test_16_公网IP末尾带点8点8点8点8点_转发(web_client, gw):
    _assert_forwarded(_post(web_client, "https://8.8.8.8./v1"), gw)


def test_17_整数写法公网IP134744072即8点8点8点8_转发(web_client, gw):
    _assert_forwarded(_post(web_client, "https://134744072/v1"), gw)


def test_18_域名末尾带点_与不带点答复相同且都转发(web_client, gw):
    r_dot = _post(web_client, "https://api.example.com./v1")
    _assert_forwarded(r_dot, gw, n=1)
    r_plain = _post(web_client, "https://api.example.com/v1")
    _assert_forwarded(r_plain, gw, n=2)
    assert (r_dot.status_code, r_dot.get_json()) == (r_plain.status_code, r_plain.get_json())


def test_19_普通域名api点example点com_转发回归(web_client, gw):
    _assert_forwarded(_post(web_client, "https://api.example.com/v1"), gw)


def test_20_含数字但最后一段是字母的域名_都转发(web_client, gw):
    urls = ["https://v1.example.com/v1", "https://a1b2.example.com/v1"]
    for i, url in enumerate(urls, start=1):
        _assert_forwarded(_post(web_client, url), gw, n=i)


def test_21_本机三名127点0点0点1_localhost_方括号IPv6回环_都转发回归(web_client, gw):
    urls = ["http://127.0.0.1:8320", "http://localhost:8320", "http://[::1]:8320"]
    for i, url in enumerate(urls, start=1):
        _assert_forwarded(_post(web_client, url), gw, n=i)


# ------------------------------------------------------------ 逃生门（22）

def test_22_进程环境逃生门为1_内网末尾带点写法照旧转发(web_client, gw, no_escape, monkeypatch):
    monkeypatch.setenv(ESCAPE, "1")
    _assert_forwarded(_post(web_client, "https://192.168.1.1./v1"), gw)


# ------------------------------------------------------------ 补充（32 入口 1 部分、33、34）

def test_32_入口1_连续两个点127点0点0点1点点_400_bad_url非内网文案零转发(web_client, gw):
    _assert_bad_host(web_client, gw, "https://127.0.0.1../v1", "127.0.0.1..")


def test_33_零地址简写0_00与单段1_各自400内网文案零转发(web_client, gw):
    for url in ["https://0/v1", "https://00/v1", "https://1/v1"]:
        _assert_private(web_client, gw, url)


def test_34_开头空标签点example点com_400_bad_url非内网文案零转发(web_client, gw):
    _assert_bad_host(web_client, gw, "https://.example.com/v1", ".example.com")
