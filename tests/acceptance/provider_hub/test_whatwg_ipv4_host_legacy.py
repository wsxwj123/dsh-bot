# -*- coding: utf-8 -*-
"""whatwg-ipv4-host 验收用例（黑盒，入口 2：旧路径 POST /hub/api/provider）。

唯一需求来源：`.devflow/whatwg-ipv4-host-接口.md` 第 23-31 条与第 32 条的入口 2 部分。
被内网判定拒绝 → 400 `bad_base_url_private`；主机写法非法 → 400 `bad_base_url`。
入口 2 的逃生门只读进程环境：经 make_client(HUB_ALLOW_PRIVATE_BASE_URL="1") 设置；
其余用例由本目录 conftest 的 autouse 夹具清掉该变量，HUB_ENV_FILE 指向 tmp_path。

不依赖本机真实 DNS：本模块把标准库解析函数换成「任何非 IP 字面量、非 localhost 的名字
一律解析成公网 8.8.8.8」。被拒用例在这种解析器下仍须被拒，才证明判定不经解析器。
"""
import ipaddress
import socket

import pytest

from conftest import _Api, provider_payload

OLD_PROVIDER = "/hub/api/provider"
ESCAPE = "HUB_ALLOW_PRIVATE_BASE_URL"
PUBLIC_IP = "8.8.8.8"


def _is_ip_literal(host):
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


@pytest.fixture(autouse=True)
def public_resolver(monkeypatch):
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


def _create(api, base_url):
    return api.post(OLD_PROVIDER, provider_payload(base_url=base_url))


def _assert_error(code, body, url, error):
    assert code == 400, (url, code, body)
    assert body.get("error") == error, (url, body)


# ------------------------------------------------------------ 内网判定（23、24）

def test_23_旧路径_192点168点1点1末尾带点_400_bad_base_url_private(api):
    url = "https://192.168.1.1./v1"
    code, body = _create(api, url)
    _assert_error(code, body, url, "bad_base_url_private")


def test_24_旧路径_整数写法2130706433即127点0点0点1_400_bad_base_url_private(api):
    url = "https://2130706433/v1"
    code, body = _create(api, url)
    _assert_error(code, body, url, "bad_base_url_private")


# ------------------------------------------------------------ 主机写法非法（25-30、32）

def test_25_旧路径_五段数字1点2点3点4点5_400_bad_base_url(api):
    url = "https://1.2.3.4.5/v1"
    code, body = _create(api, url)
    _assert_error(code, body, url, "bad_base_url")


def test_26_旧路径_主机名含百分号转义127点0点0点百分号31_400_bad_base_url(api):
    url = "https://127.0.0.%31/v1"
    code, body = _create(api, url)
    _assert_error(code, body, url, "bad_base_url")


def test_27_旧路径_逃生门为1时五段数字仍400_bad_base_url(make_client):
    c, _ = make_client(HUB_ALLOW_PRIVATE_BASE_URL="1")
    url = "https://1.2.3.4.5/v1"
    code, body = _Api(c).post(OLD_PROVIDER, provider_payload(base_url=url))
    _assert_error(code, body, url, "bad_base_url")


def test_28_旧路径_含反斜杠加at的绕过写法_400_bad_base_url(api):
    url = "https://127.0.0.1\\@api.example.com/v1"
    code, body = _create(api, url)
    _assert_error(code, body, url, "bad_base_url")


def test_29_旧路径_逃生门为1时反斜杠加at写法仍400_bad_base_url(make_client):
    c, _ = make_client(HUB_ALLOW_PRIVATE_BASE_URL="1")
    url = "https://127.0.0.1\\@api.example.com/v1"
    code, body = _Api(c).post(OLD_PROVIDER, provider_payload(base_url=url))
    _assert_error(code, body, url, "bad_base_url")


def test_30_旧路径_主机后含控制字符U0001_400_bad_base_url(api):
    url = "https://127.0.0.1\u0001/v1"
    code, body = _create(api, url)
    _assert_error(code, body, url, "bad_base_url")


def test_32_旧路径_连续两个点127点0点0点1点点_400_bad_base_url(api):
    url = "https://127.0.0.1../v1"
    code, body = _create(api, url)
    _assert_error(code, body, url, "bad_base_url")


# ------------------------------------------------------------ 反向：% 只在用户名密码里（31）

def test_31_旧路径_百分号只在用户名密码里_结果与不带百分号相同(api):
    code_pct, body_pct = _create(api, "https://user:p%40ss@api.example.com/v1")
    code_plain, body_plain = _create(api, "https://user:pass@api.example.com/v1")
    assert (code_pct, body_pct.get("error")) == (code_plain, body_plain.get("error")), \
        ((code_pct, body_pct), (code_plain, body_plain))
