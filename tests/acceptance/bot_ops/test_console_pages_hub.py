# -*- coding: utf-8 -*-
"""页面服务验收：适配服务进程（`moments.adapter_service`）里新挂的三页与它们的接口。

依据只有三份：`.devflow/BRIEF-页面服务.md`、`INTERFACE-页面服务.md`、
`INTERFACE-适配服务.md` 第 1、2 节。不读实现。

怎么发请求：
- adapter_util.py 的 `adapter` 夹具（令牌文件经 DSH_CONSOLE_TOKEN_FILE 指到临时目录，
  假 launchctl、假家目录都已换好），用 `_hub()` 发，默认带对的令牌；
- 原先拿 8765 当对照的逐字比对用例随 8765 下线删除；还要守的几条（令牌文件换内容、百分号编码的
  供应商名、泄露用例的前提）改成断言写死的期望值。百分号编码那组的期望值是下线前在 8765 与
  17990 上各量一次、两边一致后取下来的；另两条是 17990 上的实测值。

红基线：/hub/... 还没挂上时，带对令牌的用例红在 404；没过鉴权的那几条现在就绿——
适配服务已有的鉴权对任何路径都先回 401，挂上之后它们守的是"新挂的路由没有绕过鉴权"。
"""
import json
import logging
from pathlib import Path
from urllib.parse import quote

import pytest

from .adapter_util import (  # noqa: F401  adapter、console_guard 是夹具，导入进来才能用
    ADAPTER_TOKEN,
    OTHER_TOKEN,
    PROVIDER_KEY,
    TG_TOKEN,
    WRONG_TOKEN,
    adapter,
    assert_unauthorized,
    body_of,
    console_guard,
    response_text,
)

# ---------------------------------------------------------------- 常量（假值全是编的）
TOKEN_HEADER = "Bearer " + ADAPTER_TOKEN
WRONG_HEADER = "Bearer " + WRONG_TOKEN
NO_AUTH = [None, WRONG_HEADER]
NO_AUTH_IDS = ["没带令牌", "令牌不对"]
#: 浏览器打开页面时的 Accept：用来确认页面请求没过鉴权时也回 JSON、不跳登录页
BROWSER = {"Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"}

NAV_MARK = "<!-- console-nav -->"
#: 8765 导航条里的高亮项，三页各恰好一处（见 test_pages_structure.py）
NAV_HIGHLIGHT = 'class="chip on"'
#: 接口约定第 3 节举的 8765 导航链接文字
NAV_WORDS = ("旧系统供应商", "系统参数")

PAGES = ["/hub/bots", "/hub/addbot", "/hub/dsh-model"]
BOT = "botalpha"
VENDOR = "fake-vendor-b"
GHOST_JOB = "deadbeef"
JOB_URL = "/hub/api/bots/restart/%s"
ENABLED_URL = "/hub/api/bots/%s/enabled" % BOT
#: 假 Telegram 认这个令牌时，测令牌接口回的状态码（17990 上实测）
TEST_TOKEN_STATUS = 200
#: 保存供应商时转给网关的路径、假网关的应答、17990 回的状态码（17990 上实测）
GW_SAVE = "/v1/provider/save"
SAVE_REPLY = {"ok": True, "kind": "created", "name": "fake-vendor-new", "count": 0, "reason": None,
              "text": "已添加供应商「fake-vendor-new」。", "epoch_changed": False}
SAVE_STATUS = 200
#: 有一只 bot 时 GET /hub/api/bots 响应体的顶层键（17990 上实测）
BOTS_LIST_KEYS = ["bots", "disabled", "overrides", "restart_available", "restart_reason", "sources"]


def _prov(op, name=VENDOR):
    """供应商那组接口的路径：名字按百分号编码放进路径。"""
    return "/hub/api/dsh-model/provider/%s/%s" % (quote(name, safe=""), op)


#: 名单内的每个入口各一个请求：(方法, 路径, 请求体)。请求体是猜的形状，没过鉴权时本来就不该被看。
LISTED = [
    ("GET", "/hub/bots", None),
    ("GET", "/hub/addbot", None),
    ("GET", "/hub/dsh-model", None),
    ("GET", "/hub/api/bots", None),
    ("POST", "/hub/api/bots", {"id": "botnew", "display_name": "新来的", "telegram_token": TG_TOKEN}),
    ("GET", "/hub/api/bots/templates", None),
    ("POST", "/hub/api/bots/test_token", {"telegram_token": TG_TOKEN}),
    ("GET", "/hub/api/bots/%s/edit" % BOT, None),
    ("POST", "/hub/api/bots/%s/edit" % BOT, {"display_name": "改过的名字"}),
    ("POST", ENABLED_URL, {"enabled": False}),
    ("POST", "/hub/api/bots/%s/restart" % BOT, {}),
    ("POST", "/hub/api/bots/restart", {}),
    ("GET", JOB_URL % GHOST_JOB, None),
    ("GET", "/hub/api/dsh-model", None),
    ("POST", "/hub/api/dsh-model/%s" % BOT, {"provider": VENDOR, "model": "vb-small"}),
    ("GET", "/hub/api/dsh-model/%s/effort" % BOT, None),
    ("POST", "/hub/api/dsh-model/%s/effort" % BOT, {"effort": "high"}),
    ("POST", "/hub/api/dsh-model/provider/save", {"name": "fake-vendor-new", "key": PROVIDER_KEY}),
    ("GET", "/hub/params", None),
    ("GET", "/hub/api/params", None),
    ("POST", "/hub/api/params", {"values": {}, "version": "x"}),
    ("GET", "/hub/api/params/raw", None),
    ("POST", "/hub/api/params/raw", {"text": "user_display_name: x\n", "version": "x"}),
    ("GET", "/hub/api/params/backups", None),
    ("POST", "/hub/api/params/backups/20261029-021500/restore", {"version": "x"}),
] + [("POST", _prov(op), {}) for op in ("preview", "models", "refresh", "remove", "test")]

#: 名单外的 /hub/ 路径：约定第 3 节举的例子，加上"不规范化"推出来的几个（末尾斜杠、双斜杠）
UNLISTED = [
    ("GET", "/hub"),
    ("GET", "/hub/"),
    ("GET", "/hub/provider"),
    ("GET", "/hub/setup"),
    ("GET", "/hub/api/params/nope"),
    ("GET", "/hub/api/params/"),
    ("GET", "/hub/api/provider"),
    ("POST", "/hub/api/provider"),
    ("POST", "/hub/api/oauth/callback"),
    ("GET", "/hub/bots/"),
    ("GET", "/hub//bots"),
    ("GET", "/hub/api/bots/%s" % BOT),
    ("POST", "/hub/api/dsh-model/provider/%s/rename" % VENDOR),
]

#: 名单内的路径，用了名单外的方法
WRONG_METHOD = [
    ("POST", "/hub/bots"),
    ("DELETE", "/hub/addbot"),
    ("PUT", "/hub/dsh-model"),
    ("PUT", "/hub/api/bots"),
    ("DELETE", "/hub/api/bots"),
    ("POST", "/hub/api/bots/templates"),
    ("GET", "/hub/api/bots/test_token"),
    ("DELETE", "/hub/api/bots/%s/edit" % BOT),
    ("GET", ENABLED_URL),
    ("GET", "/hub/api/bots/%s/restart" % BOT),
    ("GET", "/hub/api/bots/restart"),
    ("POST", JOB_URL % GHOST_JOB),
    ("POST", "/hub/api/dsh-model"),
    ("GET", "/hub/api/dsh-model/%s" % BOT),
    ("PUT", "/hub/api/dsh-model/%s/effort" % BOT),
    ("GET", "/hub/api/dsh-model/provider/save"),
    ("GET", _prov("preview")),
    ("GET", _prov("remove")),
    ("POST", "/hub/params"),
    ("PUT", "/hub/api/params"),
    ("PUT", "/hub/api/params/raw"),
    ("POST", "/hub/api/params/backups"),
    ("GET", "/hub/api/params/backups/20261029-021500/restore"),
]


def _ids(rows):
    return ["%s %s" % (r[0], r[1]) for r in rows]


# ---------------------------------------------------------------- 发请求
def _hub(adapter, method, path, body=None, *, auth=TOKEN_HEADER, raw=None, headers=None):
    """向适配服务发一个请求。auth 是 Authorization 头的值，None 就不带这个头。"""
    h = dict(headers or {})
    if auth is not None:
        h["Authorization"] = auth
    kw = {"method": method, "headers": h}
    if raw is not None:
        kw["data"] = raw
        kw["content_type"] = "application/json"
    elif body is not None:
        kw["json"] = body
    return adapter.client.open(path, **kw)


def _short(obj, n=600):
    text = obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False, default=str)
    return text if len(text) <= n else text[:n] + "…（截断）"


# ---------------------------------------------------------------- 文件快照
def _tree(root):
    """root 下每个文件的相对路径 → 字节。"""
    root = Path(root)
    return {str(p.relative_to(root)): p.read_bytes() for p in sorted(root.rglob("*")) if p.is_file()}


def _tree_changes(before, after):
    added = sorted(set(after) - set(before))
    gone = sorted(set(before) - set(after))
    changed = sorted(k for k in set(before) & set(after) if before[k] != after[k])
    return {"多出": added, "没了": gone, "变了": changed}


# ---------------------------------------------------------------- 假网关：什么都答、原样回显
class _EchoRoutes(dict):
    """塞给 RecordingGateway 当应答表：任何方法、任何路径都回 200，并把收到的方法、路径、体写回去。"""

    def get(self, key, default=None):
        return lambda rec: (200, {"ok": True, "echo": {"method": rec["method"], "path": rec["path"],
                                                        "json": rec["json"]}})


# ================================================================ 鉴权
@pytest.mark.parametrize("auth", NO_AUTH, ids=NO_AUTH_IDS)
@pytest.mark.parametrize("method,path,body", LISTED, ids=_ids(LISTED))
def test_名单内_没带或带错令牌_401固定JSON_页面也不跳转(adapter, method, path, body, auth):
    adapter.bot(BOT)
    r = _hub(adapter, method, path, body, auth=auth, headers=BROWSER)
    assert "Location" not in r.headers, "没过鉴权不许跳转，实际跳到 %r" % r.headers.get("Location")
    assert_unauthorized(r)


#: (说明, Authorization 头, 查询串, 发请求前对令牌文件做的事)
AUTH_VARIANTS = [
    ("写法不是Bearer", "Token " + ADAPTER_TOKEN, "", None),
    ("只有令牌没写Bearer", ADAPTER_TOKEN, "", None),
    ("令牌少最后一位", "Bearer " + ADAPTER_TOKEN[:-1], "", None),
    ("令牌多一位", "Bearer " + ADAPTER_TOKEN + "0", "", None),
    ("Bearer后面是空的", "Bearer ", "", None),
    ("令牌放在查询参数里不带头", None, "?token=%s&access_token=%s" % (ADAPTER_TOKEN, ADAPTER_TOKEN), None),
    ("令牌文件运行中被清空", TOKEN_HEADER, "", "empty"),
    ("令牌文件运行中被删", TOKEN_HEADER, "", "delete"),
]
AUTH_SAMPLES = [("GET", "/hub/bots", None), ("GET", "/hub/api/bots", None),
                ("POST", ENABLED_URL, {"enabled": False})]


@pytest.mark.parametrize("sample", AUTH_SAMPLES, ids=_ids(AUTH_SAMPLES))
@pytest.mark.parametrize("variant", AUTH_VARIANTS, ids=[v[0] for v in AUTH_VARIANTS])
def test_鉴权_各种不对的带法_一律401固定JSON(adapter, launchctl, variant, sample):
    _, header, query, file_action = variant
    method, path, body = sample
    adapter.bot(BOT)
    assert adapter.client is not None          # 先把应用建好，令牌文件的变化发生在"运行中"
    if file_action == "empty":
        adapter.token_file.write_text("  \n", encoding="utf-8")
    elif file_action == "delete":
        adapter.token_file.unlink()
    r = _hub(adapter, method, path + query, body, auth=header)
    assert_unauthorized(r)
    assert launchctl.calls() == [], "没过鉴权却调了启动项管理程序：%r" % launchctl.calls()


@pytest.mark.parametrize("auth", NO_AUTH, ids=NO_AUTH_IDS)
@pytest.mark.parametrize("method,path,body", LISTED, ids=_ids(LISTED))
def test_名单内_没过鉴权_不调外部程序_不发请求_临时目录一字不变(
        adapter, launchctl, bun, telegram, method, path, body, auth):
    gw = adapter.model_gateway()
    adapter.bot(BOT, gw_port=gw.port)
    assert adapter.client is not None          # 先建好应用：建应用本身留下的东西不算这次请求的
    before = _tree(adapter.sandbox.tmp)
    r = _hub(adapter, method, path, body, auth=auth)
    assert r.status_code == 401, "应为 401，实际 %s" % r.status_code
    assert launchctl.calls() == [], "调了启动项管理程序：%r" % launchctl.calls()
    assert bun.calls() == [], "调了 bun：%r" % bun.calls()
    assert telegram.hits == [], "向 Telegram 发了请求：%r" % telegram.hits
    assert gw.requests == [], "向 bot 的网关发了请求：%r" % [(q["method"], q["path"]) for q in gw.requests]
    changes = _tree_changes(before, _tree(adapter.sandbox.tmp))
    assert not any(changes.values()), "没过鉴权却动了文件：%r" % changes


def test_令牌文件运行中换了内容_旧令牌401_新令牌放行且回原来那份bot列表(adapter):
    adapter.bot(BOT)
    before = _hub(adapter, "GET", "/hub/api/bots")
    assert before.status_code == 200, "前提：换令牌前用原令牌应为 200，实际 %d" % before.status_code
    adapter.token_file.write_text("\n  %s  \n" % OTHER_TOKEN, encoding="utf-8")   # 首尾空白不算令牌
    assert_unauthorized(_hub(adapter, "GET", "/hub/api/bots"))
    r = _hub(adapter, "GET", "/hub/api/bots", auth="Bearer " + OTHER_TOKEN)
    assert r.status_code == 200, "换成新令牌后应放行，实际 %d：%s" % (r.status_code, _short(r.get_data(as_text=True)))
    assert r.mimetype == "application/json", r.headers.get("Content-Type")
    body = r.get_json()
    assert sorted(body) == BOTS_LIST_KEYS, "响应体的键应为 %r，实际 %r" % (BOTS_LIST_KEYS, sorted(body))
    assert [b.get("id") for b in body["bots"]] == [BOT], body["bots"]
    assert body == before.get_json(), "新令牌拿到的 bot 列表应与换令牌前一致"


# ================================================================ 名单外路径与错方法
@pytest.mark.parametrize("method,path", UNLISTED, ids=_ids(UNLISTED))
def test_名单外的hub路径_带对令牌_404_not_found且不跳转(adapter, method, path):
    adapter.bot(BOT)
    r = _hub(adapter, method, path)
    assert "Location" not in r.headers, "不许把路径规范化后跳转，实际跳到 %r" % r.headers.get("Location")
    body = body_of(r)
    assert r.status_code == 404, "应为 404，实际 %s：%r" % (r.status_code, body)
    assert body.get("ok") is False and body.get("code") == "not_found", body


@pytest.mark.parametrize("method,path", WRONG_METHOD, ids=_ids(WRONG_METHOD))
def test_名单内路径_用了名单外的方法_405且没触发启停(adapter, launchctl, method, path):
    adapter.bot(BOT)
    r = _hub(adapter, method, path)
    assert r.status_code == 405, "应为 405，实际 %s：%s" % (r.status_code, _short(r.get_data(as_text=True)))
    assert launchctl.calls() == [], "错方法却调了启动项管理程序：%r" % launchctl.calls()


#: 没过鉴权时连路径、方法、请求体都不该看：名单外、错方法、坏请求体一律先回 401
GATE_FIRST = ([(m, p, None) for m, p in UNLISTED] + [(m, p, None) for m, p in WRONG_METHOD]
              + [("POST", ENABLED_URL, "{坏的"), ("POST", "/hub/api/dsh-model/provider/save", "[1, 2")])
GATE_FIRST_IDS = ["%s %s%s" % (m, p, " 坏请求体" if raw else "") for m, p, raw in GATE_FIRST]


@pytest.mark.parametrize("auth", NO_AUTH, ids=NO_AUTH_IDS)
@pytest.mark.parametrize("method,path,raw", GATE_FIRST, ids=GATE_FIRST_IDS)
def test_名单外路径_错方法_坏请求体_没过鉴权都先回401(adapter, method, path, raw, auth):
    r = _hub(adapter, method, path, auth=auth, raw=raw.encode("utf-8") if raw else None)
    assert "Location" not in r.headers, "没过鉴权不许跳转，实际跳到 %r" % r.headers.get("Location")
    assert_unauthorized(r)


# ================================================================ 三页与导航
def _page(adapter, page):
    r = _hub(adapter, "GET", page)
    assert r.status_code == 200, "%s 带对令牌应为 200，实际 %s：%s" % (
        page, r.status_code, _short(r.get_data(as_text=True)))
    return r


@pytest.mark.parametrize("page", PAGES)
def test_三页_带对令牌_回200的HTML且恰有一行占位注释(adapter, page):
    adapter.bot(BOT)
    r = _page(adapter, page)
    assert r.mimetype == "text/html", "页面应回 HTML，实际 %r" % r.headers.get("Content-Type")
    html = r.get_data(as_text=True)
    assert html.count(NAV_MARK) == 1, "%s 应恰有一处 %s，实际 %d 处" % (page, NAV_MARK, html.count(NAV_MARK))
    assert NAV_MARK in [ln.strip() for ln in html.splitlines()], "%s 要单独占一行" % NAV_MARK


@pytest.mark.parametrize("page", PAGES)
def test_三页_带对令牌_页面里没有本系统导航条的元素(adapter, page):
    adapter.bot(BOT)
    html = _page(adapter, page).get_data(as_text=True)
    assert NAV_HIGHLIGHT not in html, "%s 里还有导航条的高亮项 %s" % (page, NAV_HIGHLIGHT)
    for word in NAV_WORDS:
        assert word not in html, "%s 里还有 8765 导航的链接文字「%s」" % (page, word)


# ================================================================ 供应商名的百分号编码
#: (说明, 路径里那一段（已编码）, 合法时转给网关的名字；None 表示名字不合法、不该转给网关)
ENCODED_NAMES = [
    ("中文和空格", quote("测试 供应商", safe=""), None),
    ("名字里本身带百分号", quote("百分号%20名", safe=""), None),     # 只解码一次得「百分号%20名」，不合法
    ("合法名字里有字母被编码", "%46ake_Vendor-B", "Fake_Vendor-B"),
    ("编码后的百分号_只解一次", "Fake%2546", None),                 # 解一次是 Fake%46（不合法）；解两次会变成合法的 FakeF
]
BAD_PROVIDER = {"ok": False, "error": "bad_provider", "text": "供应商名字不合法"}
#: models 这一操作不带 action 时的回应：名字合法也不转给网关
BAD_ACTION = {"ok": False, "error": "bad_action", "text": "action 只能是 add、remove、set_context、set_input"}


def _echo_gateway(adapter):
    gw = adapter.gateway()
    gw.routes = _EchoRoutes()
    return gw


@pytest.mark.parametrize("op", ["preview", "models", "refresh", "test", "remove"])
@pytest.mark.parametrize("label,segment,name", ENCODED_NAMES, ids=[n[0] for n in ENCODED_NAMES])
def test_供应商名按百分号编码只解码一次_合法的原样转给网关_不合法的400且不转(adapter, label, segment, name, op):
    gw = _echo_gateway(adapter)
    adapter.bot(BOT, gw_port=gw.port)
    r = _hub(adapter, "POST", "/hub/api/dsh-model/provider/%s/%s" % (segment, op), {})
    seen = [(q["method"], q["path"], q["json"]) for q in gw.requests]
    if name is None:
        want_status, want_body, want_seen = 400, BAD_PROVIDER, []
    elif op == "models":
        want_status, want_body, want_seen = 400, BAD_ACTION, []
    else:
        forwarded = ("POST", "/v1/provider/%s" % op, {"name": name})
        want_status, want_seen = 200, [forwarded]
        want_body = {"ok": True, "echo": {"method": forwarded[0], "path": forwarded[1], "json": forwarded[2]}}
    assert (r.status_code, r.mimetype) == (want_status, "application/json"), "实际 %d %s：%s" % (
        r.status_code, r.mimetype, _short(r.get_data(as_text=True)))
    assert r.get_json() == want_body
    assert seen == want_seen, "转给网关的请求不对：%r" % (seen,)


# ================================================================ 令牌与密钥不外泄
#: (方法, 路径, 应得状态码)：先确认请求真的到了该到的地方，再看有没有带出令牌
LEAK_PROBES = [("GET", "/hub/bots", 200), ("GET", "/hub/addbot", 200), ("GET", "/hub/dsh-model", 200),
               ("GET", "/hub/api/bots", 200), ("GET", "/hub/params", 200),
               ("GET", "/hub/api/params", 200), ("DELETE", "/hub/api/bots", 405)]


@pytest.mark.parametrize("method,path,status", LEAK_PROBES, ids=_ids(LEAK_PROBES))
def test_带对令牌_响应体和响应头里都不出现令牌原文(adapter, method, path, status):
    adapter.bot(BOT)
    r = _hub(adapter, method, path)
    assert r.status_code == status, "%s %s 应为 %d，实际 %d" % (method, path, status, r.status_code)
    assert ADAPTER_TOKEN not in response_text(r), "%s %s 的响应里出现了令牌原文" % (method, path)


def test_请求头里的令牌和请求体里的令牌密钥_都不进日志和输出(adapter, telegram, caplog, capfd):
    caplog.set_level(logging.DEBUG)
    gw = adapter.model_gateway()
    adapter.bot(BOT, gw_port=gw.port)
    body_tg = "700000002:FAKE-BODY-TG-TOKEN-never-log-QQrrSStt"
    body_key = "sk-FAKE-BODY-PROVIDER-KEY-never-log-1a2b3c4d"
    got = _hub(adapter, "POST", "/hub/api/bots/test_token", {"telegram_token": body_tg})
    # 前提：这条请求真的进了处理函数（过了鉴权、路由命中），并且真的拿令牌去问了 Telegram 假桩
    assert got.status_code not in (401, 404, 405), "前提不成立：没进处理函数，实际 %d" % got.status_code
    assert got.status_code == TEST_TOKEN_STATUS, "前提：应为 %d，实际 %d：%s" % (
        TEST_TOKEN_STATUS, got.status_code, _short(got.get_data(as_text=True)))
    assert telegram.hits == [("GET", "/bot%s/getMe" % body_tg)], "前提：应向假 Telegram 问一次 getMe，实际 %r" % (
        telegram.hits,)
    gw.on("POST", GW_SAVE, 200, SAVE_REPLY)
    save_body = {"name": "fake-vendor-new", "api": "openai-completions",
                 "baseURL": "https://api.example.com/v1", "key": body_key, "mode": "create"}
    saved = _hub(adapter, "POST", "/hub/api/dsh-model/provider/save", save_body)
    # 前提：保存请求过了校验、真的带着密钥转给了假网关，否则下面"密钥不进日志"会空过
    assert saved.status_code == SAVE_STATUS, "前提：保存应为 %d，实际 %d：%s" % (
        SAVE_STATUS, saved.status_code, _short(saved.get_data(as_text=True)))
    forwarded = [q["json"] for q in gw.requests if (q["method"], q["path"]) == ("POST", GW_SAVE)]
    assert forwarded == [save_body], "前提：假网关应恰好收到这一次保存请求（含密钥），实际 %r" % (
        [(q["method"], q["path"]) for q in gw.requests],)
    _hub(adapter, "POST", "/hub/api/bots/test_token", {"telegram_token": body_tg}, auth=WRONG_HEADER)
    out, err = capfd.readouterr()
    logs = caplog.text + out + err
    for label, secret in (("适配服务令牌", ADAPTER_TOKEN), ("请求体里的 Telegram 令牌", body_tg),
                          ("请求体里的供应商密钥", body_key)):
        assert secret not in logs, "%s出现在日志或输出里" % label
