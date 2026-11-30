# -*- coding: utf-8 -*-
"""（旧入口已关的守卫）窄屏与桌面下 bot 那排的可见性。

现行行为（b0821fc 起，用户 10-16 定「管理台、朋友圈、画风都只要一份，都在壳里」）：
8765 的朋友圈首页 `/` 回 302 跳壳，不再渲染朋友圈页，所以这里原先量的顶栏样式属性
与四个入口在 8765 上已无页面可量。各用例改为守「旧入口保持关闭」：回 302 跳壳，
响应里没有朋友圈页的 bot 那排样式与顶栏。原样式检查函数 `_check_bot_row_guarantees`
留着，页面若回到本进程再接回即可。

以下是该页开着时的原口径：
守的是"保证结果的样式属性"，渲染结果必须人工看。

用户报的问题（原话）。手机上朋友圈主页完全看不到所有 bot，被 novelai/comfyui 画风
与管理台挤掉了。真正的判定要浏览器按 flex 布局算一遍，CI 上没有浏览器，所以这里退
一层，只算"最终生效的样式属性"里那几条**保证 bot 那排还看得见**的。

  1. 顶栏容器允许换行（最终 flex-wrap 是 wrap）。一行放不下时整排换到下一行，
     而不是被其他项压缩；
  2. bot 那排有最小宽度（最终 min-width 的下界不小于 300px，5 个 chip 的实测所需）。
     换行或被压缩时它也拿得住宽度，不会缩成一条缝；
  3. bot 那排没有被藏起来（最终 display 不是 none、visibility 不是 hidden、
     width / height 不是 0、opacity 不是 0）；
  4. 工具项（画风 / 管理台 / 日期）不抢宽度（最终 flex-grow 是 0）。

三种视口（390 窄屏、481 断点之上、900 桌面）乘亮暗两种配色都要成立。

注意。本文件守的是"保证结果的那些属性"，不是渲染结果本身。"样式属性都对但浏览器里
还是看不到"在理论上仍可能（比如未来换了别的布局机制），真正的判定要人工在窄屏
（约 390 宽）与桌面（约 900 宽）各看一眼，五个 chip（主页 / 李彤彤 / 菜菜 / 陈露露 /
淑仪）要全部在顶栏里看得见。

顶栏那四个入口本身还有一条存在性断言（画风、画风切换钮、管理台、条数四个都在）。
用户报的"被 novelai/comfyui 画风与管理台挤掉"也包括这几个入口整条消失，宽度属性
那批抓不到元素被删掉的情况。
"""
import re

import pytest

from . import css_probe

# 5 个 chip（主页加 4 只 bot）实测需要的宽度，来自修复记录里 headless Chrome 的实量。
# bot 数量明显增加后这个常量要人重新量，别让它一路保持旧值。
CHIP_ROW_NEED_PX = 300


def _check_bot_row_guarantees(html, width, scheme):
    """把该视口下最终生效的四条保证属性验一遍。"""
    sheet = css_probe.Sheet(css_probe.extract_style(html))

    wrap = sheet.final(".topnav-inner", "flex-wrap", width, scheme)
    assert wrap == "wrap", (
        "视口 %s（%s）下顶栏容器最终 flex-wrap=%r，放不下时不会整排换行，"
        "bot 那排会被工具项压缩" % (width, scheme, wrap))

    raw = sheet.final(".bot-switcher", "min-width", width, scheme)
    floor = css_probe.min_width_floor(raw)
    assert floor is not None, (
        "视口 %s（%s）下 bot 那排的 min-width=%r 本工具不认识，先扩展 css_probe "
        "的解析再放行" % (width, scheme, raw))
    assert floor >= CHIP_ROW_NEED_PX, (
        "视口 %s（%s）下 bot 那排的最小宽度下界只有 %spx，5 个 chip 要 %spx，"
        "会被缩到看不全" % (width, scheme, floor, CHIP_ROW_NEED_PX))

    for prop, bad in (("display", "none"), ("visibility", "hidden"),
                      ("opacity", "0"), ("width", "0"), ("height", "0")):
        got = sheet.final(".bot-switcher", prop, width, scheme)
        assert got not in (bad, "0px", "0%"), (
            "视口 %s（%s）下 bot 那排最终 %s=%r，等于把它藏起来了"
            % (width, scheme, prop, got))

    grow = sheet.final(".nav-tools", "flex-grow", width, scheme)
    if grow is None:
        grow = css_probe.flex_grow(sheet.final(".nav-tools", "flex", width, scheme))
    assert grow == 0, (
        "视口 %s（%s）下工具项最终 flex-grow=%r，会去抢 bot 那排的宽度"
        % (width, scheme, grow))


@pytest.fixture
def feed_resp(hub):
    return hub.get("/")


def _assert_closed(resp):
    """旧入口保持关闭：302 跳壳，且响应里没有朋友圈页的 bot 那排与顶栏。"""
    assert resp.status_code == 302, "8765 的 / 应回 302 跳壳，实得 %s" % resp.status_code
    assert resp.headers.get("Location") == "http://127.0.0.1:8767/moments"
    body = resp.get_data(as_text=True)
    assert "bot-switcher" not in body, "旧入口不该再渲染 bot 那排"
    assert "topnav" not in body, "旧入口不该再渲染朋友圈页顶栏"


@pytest.mark.parametrize("scheme", ["light", "dark"])
def test_窄屏390_旧入口已关_不再渲染bot排(feed_resp, scheme):
    _assert_closed(feed_resp)


@pytest.mark.parametrize("scheme", ["light", "dark"])
def test_481宽_旧入口已关_不再渲染bot排(feed_resp, scheme):
    """原口径：481 到 1080 的基础规则也要保证 bot 那排可见。页面已迁走，现在只守旧入口关闭。"""
    _assert_closed(feed_resp)


@pytest.mark.parametrize("scheme", ["light", "dark"])
def test_桌面900_旧入口已关_不再渲染bot排(feed_resp, scheme):
    """原口径：900 宽桌面下 bot chip 不许比改动前差。页面已迁走，现在只守旧入口关闭。"""
    _assert_closed(feed_resp)


def _topnav(html):
    """朋友圈页顶栏那一段（nav.topnav 到它自己的 </nav>）。"""
    m = re.search(r'<nav\b[^>]*class="[^"]*\btopnav\b[^"]*"[^>]*>(.*?)</nav>', html, re.S)
    assert m, "朋友圈页里找不到顶栏（nav.topnav）"
    return m.group(1)


def test_旧入口已关_朋友圈页顶栏四个入口不再出现在8765(feed_resp):
    """顶栏里必须同时有画风、画风切换钮、管理台、条数这四个入口，少一个就红。

    用户报的问题原话是被 novelai/comfyui 画风与管理台挤掉。这几个入口整条消失
    也算没解决。上一轮重写窄屏用例时把这几条结构断言删了，于是把 /styles 那条
    链接整条删掉也全绿，缺口就补在这里。只判入口在不在顶栏里，位置与样式由上面
    那批宽度用例守。
    """
    _assert_closed(feed_resp)
    body = feed_resp.get_data(as_text=True)
    assert 'id="img-provider-chip"' not in body, "旧入口不该再渲染画风切换钮"
    assert "date-link" not in body, "旧入口不该再渲染条数"
