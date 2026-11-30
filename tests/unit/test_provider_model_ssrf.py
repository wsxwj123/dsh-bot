# -*- coding: utf-8 -*-
"""INTERFACE §3.3 SSRF 收口。全部注入假解析器，不发一次真 DNS。"""
import ipaddress

import pytest

from conftest import payload, no_dns, dns_to
from moments.provider_model import HubError, _check_base_url, validate_provider_payload
from moments.provider_model import (
    _BAD_BRACKET_TEXT, _BAD_HOST_EMPTY_LABEL_TEXT, _BAD_HOST_PERCENT_TEXT, _BAD_IPV4_HOST_TEXT,
    _BAD_URL_CHAR_TEXT,
    _BadIPv4Host, _ipv4_number, _whatwg_ipv4)


def code(url, resolve=no_dns, allow_private=False):
    try:
        validate_provider_payload(payload(base_url=url), allow_private=allow_private,
                                  resolve=resolve)
        return "ok"
    except HubError as e:
        return e.error


@pytest.mark.parametrize("url", ["http://127.0.0.1:8317/v1", "http://192.168.1.1/",
                                 "http://169.254.169.254/", "http://10.0.0.5/v1",
                                 "http://172.16.0.1/", "http://[::1]:8317/v1",
                                 "http://0.0.0.0:8080/", "http://224.0.0.1/",
                                 "http://240.0.0.1/", "http://[fe80::1]/",
                                 "http://[fc00::1]/"])
def test_IP字面量内网一律400(url):
    assert code(url) == "bad_base_url_private", url


def test_ipv4_mapped_ipv6不能绕过():
    """::ffff:127.0.0.1 的 is_loopback 是 False，直接判等于留后门。"""
    assert code("http://[::ffff:127.0.0.1]:8317/v1") == "bad_base_url_private"


def test_域名解析到回环要拦_localhost():
    assert code("http://localhost:17801/v1", resolve=dns_to("127.0.0.1")) == \
        "bad_base_url_private"


def test_域名解析到内网要拦_自建网关():
    assert code("https://gw.internal/v1", resolve=dns_to("10.1.2.3")) == \
        "bad_base_url_private"


def test_多条A记录里有一条内网就拦():
    assert code("https://mixed.example.com/v1",
                resolve=dns_to("93.184.216.34", "192.168.0.9")) == "bad_base_url_private"


@pytest.mark.parametrize("url", ["https://api.deepseek.com/v1", "http://93.184.216.34/v1",
                                 "https://gw.example.com", "https://[2606:4700::1]/v1"])
def test_公网地址放行(url):
    assert code(url, resolve=dns_to("93.184.216.34")) == "ok"


def test_解析不出来的域名放行():
    """DNS 挂了不该把用户的合法配置判成非法（挡不掉就放行，只挡直接利用）。"""
    assert code("https://api.deepseek.com/v1", resolve=no_dns) == "ok"


def test_解析器抛异常不会冒泡成500():
    """默认解析器自己吞掉 gaierror；这里验注入的解析器返回垃圾也不炸。"""
    assert code("https://x.example.com/v1", resolve=lambda h: ["不是IP", ""]) == "ok"


@pytest.mark.parametrize("url", ["http://127.0.0.1:8317/v1", "http://192.168.1.1/"])
def test_逃生门开启后同样输入放行(url):
    assert code(url, allow_private=True) == "ok"


def test_逃生门不放行畸形url():
    """逃生门只跳过内网判定，不跳过"必须是 http(s) 绝对地址"。"""
    assert code("不是url", allow_private=True) == "bad_base_url"


def _resolver_must_not_run(host):
    pytest.fail("数字结尾主机不该交给解析器：%r" % host)


def test_整数写法按WHATWG识别为字面量_不调解析器():
    """http://2130706433/ 网关按 WHATWG 换算成 127.0.0.1；这里同样当字面量判，不靠 DNS 兜。"""
    assert code("http://2130706433/", resolve=_resolver_must_not_run) == "bad_base_url_private"


def test_带用户名密码的netloc取的是host不是userinfo():
    """http://evil.com@127.0.0.1/ 的真实 host 是 127.0.0.1，取错就等于被绕过。"""
    assert code("http://evil.com@127.0.0.1:8317/v1") == "bad_base_url_private"


def test_默认解析器吞掉解析异常不冒泡():
    """空 host 会让 getaddrinfo 立刻抛 gaierror（不发包），验证它被吞成空列表。"""
    from moments.provider_model import resolve_host
    assert resolve_host("") == []


# ---------------- BUG-05：urlsplit 自己会抛，必须 400 不是 500 ----------------

@pytest.mark.parametrize("url", ["http://[::1", "http://[fe80::1/v1",
                                 "http://127.0.0.1:99999/v1", "http://127.0.0.1:-1/v1",
                                 "http://127.0.0.1:abc/v1"])
def test_畸形URL一律bad_base_url而不是冒泡成500(url):
    assert code(url) == "bad_base_url", url


@pytest.mark.parametrize("allow", [False, True])
def test_多余右括号被urlsplit读成回环_按方括号写法错误拦住(allow):
    """`http://[::1]]:80/` 不抛异常，hostname 是 ::1；`]` 后不是端口，WHATWG 判非法，逃生门也拒。"""
    assert code("http://[::1]]:80/", allow_private=allow) == "bad_base_url"


@pytest.mark.parametrize("allow", [False, True])
@pytest.mark.parametrize("url", ["http://[2606:4700::1111]x/", "http://[::1]x/"])
def test_方括号后跟杂字符_400固定文案_逃生门也拒(url, allow):
    with pytest.raises(HubError) as ei:
        _check_base_url(url, allow_private=allow, resolve=_resolver_must_not_run)
    assert (ei.value.error, ei.value.detail) == ("bad_base_url", _BAD_BRACKET_TEXT), url


def test_方括号后跟端口_合法IPv6公网照常放行():
    assert code("http://[2606:4700::1111]:8443/", resolve=_resolver_must_not_run) == "ok"


# ---------------- BUG-14：方括号里只能是 IP 字面量 ----------------

@pytest.mark.parametrize("url", ["http://[gggg::1]/v1", "http://[:::::1]/",
                                 "http://[v1.fe80::a]/v1", "http://[127.0.0.1x]/",
                                 "http://[]/v1", "http://[example.com]/v1"])
def test_方括号里不是合法IPv6一律400(url):
    """解析不出地址就会落进域名分支（解析不出 → 放行），成了内网判定的旁路。"""
    assert code(url) == "bad_base_url", url


@pytest.mark.parametrize("url", ["http://[gggg::1]/v1", "http://[v1.fe80::a]/v1"])
def test_逃生门也不放行畸形方括号(url):
    assert code(url, allow_private=True) == "bad_base_url"


@pytest.mark.parametrize("url", ["http://[2606:4700::1]/v1", "http://[::ffff:1.2.3.4]/"])
def test_合法IPv6公网字面量照常放行(url):
    assert code(url) == "ok", url


# ---------------- §12.6 ㉟：Clash TUN 的 fake-IP 假阳性（T4-T6） ----------------

def test_T4_fake_IP段的字面量仍然400():
    """例外只许作用在第 2 层。滥用到字面量这层，等于把整个 SSRF 判定拆了。"""
    assert code("http://198.18.0.1/") == "bad_base_url_private"


@pytest.mark.parametrize("url", ["http://198.18.0.1/", "http://198.19.255.254:8317/v1",
                                 "http://[::ffff:198.18.0.1]/"])
def test_T4_fake_IP段字面量各形态一律400(url):
    """IPv4-mapped 形态同样是字面量，同样走第 1 层。"""
    assert code(url) == "bad_base_url_private", url


def test_T5_域名解析到fake_IP要放行():
    """TUN 事故场景：解析结果被代理接管、不携带真实目的地信息 → 不据它判。
    这条红了 = 开着 Clash TUN 的用户一个 provider 都建不了。"""
    assert code("https://api.deepseek.com/v1", resolve=dns_to("198.18.0.121")) == "ok"


def test_T6_域名解析到真内网仍然400():
    """证明第 2 层没被整层删掉 —— 只是不拿 fake-IP 当证据，别的解析结果照判。"""
    assert code("https://gw.example.com/v1", resolve=dns_to("10.0.0.5")) == \
        "bad_base_url_private"


def test_混合解析里有真内网仍然400():
    """198.18 与 10.x 并存：fake 的那条丢掉，真内网那条留着照拦。"""
    assert code("https://mixed.example.com/v1",
                resolve=dns_to("198.18.0.121", "10.0.0.5")) == "bad_base_url_private"
    assert code("https://mixed.example.com/v1",
                resolve=dns_to("10.0.0.5", "198.18.42.7")) == "bad_base_url_private"


def test_fake_IP与公网并存时按公网判_放行():
    """fake 段那条按噪声丢掉，剩下的公网地址照常放行。
    （部分代理栈只 fake 掉 A 记录、AAAA 直通，那种环境不该被判成内网。）"""
    assert code("https://api.deepseek.com/v1",
                resolve=dns_to("198.18.0.121", "93.184.216.34")) == "ok"


def test_T7_逃生门开启后真内网解析也放行():
    assert code("https://gw.example.com/v1", resolve=dns_to("10.0.0.5"),
                allow_private=True) == "ok"


def test_默认解析器路径也吃这条例外(monkeypatch):
    """路由层调 validate 时**不传** resolve，走的是模块里的 resolve_host。
    只测注入版会漏掉真正跑在生产里的那条路。"""
    from moments import provider_model
    monkeypatch.setattr(provider_model, "resolve_host", lambda _h: ["198.18.0.121"])
    assert provider_model.validate_provider_payload(
        payload(base_url="https://api.deepseek.com/v1"))["base_url"] == \
        "https://api.deepseek.com/v1"
    monkeypatch.setattr(provider_model, "resolve_host", lambda _h: ["10.0.0.5"])
    with pytest.raises(HubError) as ei:
        provider_model.validate_provider_payload(payload(base_url="https://gw.example.com/v1"))
    assert ei.value.error == "bad_base_url_private"


def test_内网文案给出可执行出路():
    """§12.6：只说"不允许"等于把用户堵死在门口，必须写清逃生门怎么开。"""
    with pytest.raises(HubError) as ei:
        validate_provider_payload(payload(base_url="http://127.0.0.1:8317/v1"),
                                  resolve=no_dns)
    assert "HUB_ALLOW_PRIVATE_BASE_URL=1" in ei.value.detail


@pytest.mark.parametrize("url", [
    "http://１２７.０.０.１:8317/v0/management",     # 全角数字
    "http://127。0。0。1:8317/",                       # 全角句号
    "http://127.0.0.1​:8317/",                   # 零宽空格
    "http://localhost‍/",                        # 零宽连接符
    "https://例子.中国/v1",                            # 中文域名要先转成 xn-- 写法
])
def test_B31_主机名里有非ASCII字符一律拒收_连逃生门也不放(url):
    for allow in (False, True):
        with pytest.raises(HubError) as e:
            _check_base_url(url, allow_private=allow, resolve=lambda h: [])
        assert e.value.error == "bad_base_url"


# ---------------- whatwg-ipv4-host：按 WHATWG URL 规则识别数字结尾主机 ----------------
# 期望值取自 .devflow/whatwg-ipv4-host.md 方案第 1 节（与 node `new URL()` 逐条对照过）；
# 末段占剩余字节、前导零、超长数字等边界按同一算法补齐。

_WHATWG_OK = [
    ("0x7f.1", "127.0.0.1"), ("0X7F.1", "127.0.0.1"), ("192.168.257", "192.168.1.1"),
    ("0300.0250.1.1", "192.168.1.1"), ("0177.0.0.1", "127.0.0.1"),
    ("0x" + "0" * 5000 + "7f.1", "127.0.0.1"),             # 十六进制前导零任意长
    ("0" * 5000 + "1.0.0.1", "1.0.0.1"),                   # 八进制前导零任意长
    ("0x", "0.0.0.0"), ("0x.0x", "0.0.0.0"), ("00", "0.0.0.0"), ("0", "0.0.0.0"),
    ("0.", "0.0.0.0"), ("1.", "0.0.0.1"), ("192.168.1.1.", "192.168.1.1"),
    ("2130706433", "127.0.0.1"), ("0xc0a80101", "192.168.1.1"), ("10.1", "10.0.0.1"),
    ("1.16777215", "1.255.255.255"), ("1.2.65535", "1.2.255.255"),
    ("4294967295", "255.255.255.255"), ("0xffffffff", "255.255.255.255"),
    ("134744072", "8.8.8.8"),
]

_WHATWG_BAD = [
    "1.2.3.4.5", "1.2.3.4.5.", "256.256.256.256", "foo.123", "a.1.", "a.0x",
    "1.16777216", "1.2.65536", "1.2.3.256", "0x100000000", "4294967296",
    "08", "09.1.1.1", "1.09", "..1", "x..1", "1..2", ".1",
    "1" * 11, "1" * 5000,                                  # 超长十进制：判失败，不触发 int 位数上限
    "1_0.0.0.1", "+1.0.0.1",                               # int() 会收的宽松写法
]

_WHATWG_DOMAIN = [
    "api.example.com", "api.example.com.", "v1.example.com", "a1b2.example.com", "localhost.",
    "example.1a", "..", "example.com..", "1.2.3.4..", "127.0.0.1..",
    "1.0.0.+1", "1.0.0.1_0", "0x+1", "1.0.0.0x_1", "foo.0xg", "1.2.3.0xg", "xn--fsq.com",
]


@pytest.mark.parametrize("host,want", _WHATWG_OK)
def test_whatwg_ipv4_能换算的写法(host, want):
    assert _whatwg_ipv4(host) == ipaddress.IPv4Address(want), host[:40]


@pytest.mark.parametrize("host", _WHATWG_BAD)
def test_whatwg_ipv4_以数字结尾但换算失败抛专用异常(host):
    with pytest.raises(_BadIPv4Host):
        _whatwg_ipv4(host)


@pytest.mark.parametrize("host", _WHATWG_DOMAIN)
def test_whatwg_ipv4_不以数字结尾按域名返回None(host):
    assert _whatwg_ipv4(host) is None, host


def test_专用异常是ValueError子类():
    assert issubclass(_BadIPv4Host, ValueError)


@pytest.mark.parametrize("part,want", [
    ("", None), ("0", 0), ("0x", 0), ("0X", 0), ("0x1F", 31), ("00", 0), ("010", 8),
    ("08", None), ("0x1g", None), ("1_0", None), ("+1", None), ("-1", None), (" 1", None),
    ("1 ", None), ("²", None), ("１", None), ("9999999999", 9999999999),
    ("10000000000", None), ("0" + "7" * 30, int("7" * 30, 8)),
])
def test_ipv4_number_显式字符集判定(part, want):
    assert _ipv4_number(part) == want, part


@pytest.mark.parametrize("url", ["http://0/", "http://00/", "http://0x/", "http://1/",
                                 "https://192.168.1.1./v1", "https://127.0.0.1./v1",
                                 "https://0x7f.1/v1", "https://0300.0250.1.1/v1",
                                 "https://169.254.169.254./latest", "https://198.18.0.1./"])
def test_数字结尾主机换算后属内网_400且不调解析器(url):
    assert code(url, resolve=_resolver_must_not_run) == "bad_base_url_private", url


@pytest.mark.parametrize("url", ["https://8.8.8.8./v1", "https://134744072/v1"])
def test_数字结尾主机换算后是公网_放行且不调解析器(url):
    assert code(url, resolve=_resolver_must_not_run) == "ok", url


@pytest.mark.parametrize("allow", [False, True])
@pytest.mark.parametrize("url", ["https://1.2.3.4.5/v1", "https://256.256.256.256/v1",
                                 "https://foo.123/v1", "https://08/v1"])
def test_换算失败_400固定文案_不调解析器_逃生门也拒(url, allow):
    with pytest.raises(HubError) as ei:
        _check_base_url(url, allow_private=allow, resolve=_resolver_must_not_run)
    assert (ei.value.error, ei.value.detail) == ("bad_base_url", _BAD_IPV4_HOST_TEXT)


def test_逃生门开时能换算的内网数字写法放行():
    assert code("https://0x7f.1/", allow_private=True) == "ok"


@pytest.mark.parametrize("allow", [False, True])
@pytest.mark.parametrize("url,text", [
    ("https://127.0.0.1\\@api.example.com/v1", _BAD_URL_CHAR_TEXT),
    ("https://api.example.com/v1\\x", _BAD_URL_CHAR_TEXT),
    ("https://127.0.0.1\u0001/v1", _BAD_URL_CHAR_TEXT),
    ("https://127.0.0.1\x00/v1", _BAD_URL_CHAR_TEXT),
    ("https://api.example.com/a b", _BAD_URL_CHAR_TEXT),
    ("https://api.exa\tmple.com/v1", _BAD_URL_CHAR_TEXT),
    ("https://api.example.com/\r\nv1", _BAD_URL_CHAR_TEXT),
    ("https://api.example.com/\x7fv1", _BAD_URL_CHAR_TEXT),
    ("https://127.0.0.%31/v1", _BAD_HOST_PERCENT_TEXT),
    ("https://192%2E168.1.1/v1", _BAD_HOST_PERCENT_TEXT),
    ("http://[fe80::1%25eth0]/v1", _BAD_HOST_PERCENT_TEXT),
    ("https://127.0.0.1../v1", _BAD_HOST_EMPTY_LABEL_TEXT),
    ("https://.example.com/v1", _BAD_HOST_EMPTY_LABEL_TEXT),
    ("https://a..example.com/v1", _BAD_HOST_EMPTY_LABEL_TEXT),
    ("https://example.com../v1", _BAD_HOST_EMPTY_LABEL_TEXT),
])
def test_结构歧义写法_400固定文案_不调解析器_逃生门也拒(url, text, allow):
    with pytest.raises(HubError) as ei:
        _check_base_url(url, allow_private=allow, resolve=_resolver_must_not_run)
    assert (ei.value.error, ei.value.detail) == ("bad_base_url", text), repr(url)


def test_固定文案不含用户输入():
    for text in (_BAD_URL_CHAR_TEXT, _BAD_HOST_PERCENT_TEXT, _BAD_HOST_EMPTY_LABEL_TEXT,
                 _BAD_IPV4_HOST_TEXT):
        assert "127.0.0" not in text and "example" not in text


@pytest.mark.parametrize("url", ["https://user:p%40ss@api.example.com/v1",
                                 "https://api.example.com/a%20b?x=%40"])
def test_百分号只在用户名密码或路径里_不拒(url):
    assert code(url, resolve=dns_to("93.184.216.34")) == "ok"


def test_非ASCII与百分号同时出现时报非ASCII():
    with pytest.raises(HubError) as ei:
        _check_base_url("http://１２７.0.0.%31/", resolve=_resolver_must_not_run)
    assert ei.value.error == "bad_base_url" and "全角" in ei.value.detail


def test_方括号只在用户名里_按普通域名判():
    assert code("http://[a]@api.example.com/v1", resolve=dns_to("93.184.216.34")) == "ok"


@pytest.mark.parametrize("allow", [False, True])
def test_方括号不在主机段开头_400(allow):
    """urlsplit 会从 `ex[::1]ample` 里取出 ::1；不按方括号主机处理就会落进域名分支。"""
    assert code("http://ex[::1]ample/v1", allow_private=allow) == "bad_base_url"


def test_合法域名末尾带一个点_仍走解析器():
    seen = []
    assert code("https://api.example.com./v1",
                resolve=lambda h: seen.append(h) or ["93.184.216.34"]) == "ok"
    assert seen == ["api.example.com."]
