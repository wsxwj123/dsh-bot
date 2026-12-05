# -*- coding: utf-8 -*-
"""从 tests/acceptance/legacy_entry 挪来的用例：只留 17990 页面名单里也提供的那几条。

legacy_entry 整个目录量的是 8765 的「旧系统供应商只留入口」（/provider 跳转、8765 门户与导航、
口令门、/api/*、/styles），随 8765 下线删除；其中打页面名单（`/hub/bots`、`/hub/addbot`、
`/hub/dsh-model`、`/hub/params` 及其 `/hub/api/*`）的用例原样挪到这里，宿主换成 17990
适配服务（本目录 conftest 的 `hub`，每个请求带对的令牌）。断言与原用例逐字相同，只去掉了
8765 专有的路径参数；两条框架级错误按 17990 的既有错误体形状（ok/code）断言；launchctl 那条
改用总闸毒丸的调用记录记账。

原出处：legacy_entry/test_json_key_order.py（键的顺序三条）；legacy_entry/test_unchanged_surface.py
里打页面名单的那几条（页面 200、授权账号、系统参数、bot 状态、供应商与模型、模板、launchctl、
两条框架级错误、不带那三个头）。那个文件里其余的用例没有挪、随 8765 下线删除：打 8765 专有入口的
（/hub 首页与卡片、/hub/provider、/styles、朋友圈跳转与 /api/*、/image、口令门与管理锁），以及打
名单外接口的（/hub/api/provider、/hub/api/claude-native/activate、/hub/api/setup/status）。
"""
import os

import pytest

#: 原 le_util.LEGACY_ONLY_HEADERS：只有旧系统那边才带的三个头
LEGACY_ONLY_HEADERS = ["X-Proxy-Generation", "X-Frame-Options", "Content-Security-Policy"]


def go(client, path, method="GET", **kw):
    """发一次请求，绝不跟随跳转。"""
    return client.open(path, method=method, follow_redirects=False, **kw)


def raw(client, path, want=200):
    r = go(client, path)
    assert r.status_code == want, "%s 期望 %s，实得 %s" % (path, want, r.status_code)
    return r.get_data(as_text=True)


def got(client, path, **kw):
    r = go(client, path, **kw)
    return r.status_code, r.get_json(silent=True)


def assert_before(text, first, second):
    """响应原文里，键 first 第一次出现的位置在键 second 之前。"""
    i, j = text.find('"%s"' % first), text.find('"%s"' % second)
    assert i != -1 and j != -1, "响应里缺键：%s=%d %s=%d，原文 %s" % (first, i, second, j, text[:300])
    assert i < j, "键被重排了：%r 应在 %r 之前，原文 %s" % (first, second, text[:300])


# ============================================================ 键的顺序（原 test_json_key_order.py）

def test_bot状态接口_sources在overrides之前(hub):
    assert_before(raw(hub, "/hub/api/bots"), "sources", "overrides")


def test_供应商与模型接口_providers在custom_providers之前(hub):
    assert_before(raw(hub, "/hub/api/dsh-model"), "providers", "custom_providers")


def test_错误体_error在detail之前(hub):
    """出错时的响应体也一样：缺 state 查授权状态，回 400 的那个体。"""
    assert_before(raw(hub, "/hub/api/oauth/status", want=400), "error", "detail")


# ============================================================ 不变的面（原 test_unchanged_surface.py）

def _launchctl_calls(total_gate):
    """总闸毒丸记下的 launchctl 调用（会话级记录，按发生顺序）。"""
    return [rec for rec in total_gate.records() if rec and rec[0] == "launchctl"]


def test_量这些接口期间_没有调launchctl(hub, total_gate):
    assert os.environ.get("HUB_LAUNCHCTL") == total_gate.poison_launchctl, \
        "前提：HUB_LAUNCHCTL 应指着总闸的毒丸，调用才记得下来"
    before = _launchctl_calls(total_gate)
    codes = {path: go(hub, path).status_code
             for path in ("/hub/api/bots", "/hub/api/dsh-model", "/hub/api/params")}
    assert codes == {"/hub/api/bots": 200, "/hub/api/dsh-model": 200, "/hub/api/params": 200}, codes
    assert _launchctl_calls(total_gate)[len(before):] == [], _launchctl_calls(total_gate)[len(before):]


@pytest.mark.parametrize("path", ["/hub/params", "/hub/bots", "/hub/addbot", "/hub/dsh-model"])
def test_页面仍是200的HTML(hub, path):
    r = go(hub, path)
    assert (r.status_code, "text/html" in (r.headers.get("Content-Type") or "")) == (200, True), \
        "%s 实得 %s %s" % (path, r.status_code, r.headers.get("Content-Type"))


def test_授权账号接口_没配cliproxy时照旧200空列表(hub):
    assert got(hub, "/hub/api/oauth/accounts") == \
        (200, {"accounts": [], "warnings": ["cliproxy_unconfigured"]})


def test_系统参数接口_照旧200并给出参数值(hub):
    code, body = got(hub, "/hub/api/params")
    assert (code, isinstance((body or {}).get("values"), dict)) == (200, True)


def test_bot状态接口_没有bot时回空列表(hub):
    code, body = got(hub, "/hub/api/bots")
    assert (code, (body or {}).get("bots"), (body or {}).get("disabled")) == (200, [], [])


def test_供应商与模型接口_没有网关时三项都是空的(hub):
    assert got(hub, "/hub/api/dsh-model") == \
        (200, {"bots": [], "providers": [], "custom_providers": []})


def test_添加bot页的模板接口_照旧200(hub):
    # 现行行为：频道目录读不到模板时，也带一项内置的基础人设模板
    assert got(hub, "/hub/api/bots/templates") == (
        200, {"templates": [{"id": "_persona_basic",
                             "display_name": "基础人设（通用模板）"}]})


@pytest.mark.parametrize("path", ["/hub/api/zz-no-such-endpoint"])
def test_不存在的接口地址_照旧是not_found的JSON(hub, path):
    # 17990 的既有约定：错误体是 {"ok": false, "code": 码名, ...}（8765 的 {"error": ...} 形状不迁移）
    code, body = got(hub, path)
    assert code == 404, (code, body)
    assert body.get("ok") is False and body.get("code") == "not_found", body


def test_只收POST的接口用GET请求_照旧是method_not_allowed的JSON(hub):
    # 17990 的既有约定：错误体是 {"ok": false, "code": 码名, ...}（8765 的 {"error": ...} 形状不迁移）
    code, body = got(hub, "/hub/api/bots/test_token")
    assert code == 405, (code, body)
    assert body.get("ok") is False and body.get("code") == "method_not_allowed", body


@pytest.mark.parametrize("path", ["/hub/api/bots"])
def test_别的页面与接口照旧不带那三个头(hub, path):
    r = go(hub, path)
    present = {h: r.headers.get(h) for h in LEGACY_ONLY_HEADERS if r.headers.get(h) is not None}
    assert present == {}, "%s 多出了这些头：%s" % (path, present)
