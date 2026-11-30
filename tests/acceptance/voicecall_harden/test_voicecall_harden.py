# -*- coding: utf-8 -*-
"""voicecall-harden（适配服务这一层）：notify voice_call 的迁出标记拦截，以及标记位置是 FIFO 时不卡住。

依据只有 .devflow/voicecall-harden-接口.md 第 1、2、3 节的 1–8、13、14 条。编号对应清单条目。
"""
import sys

import pytest

from . import hv_util as hv

MOVED_BODY = {"ok": False, "code": "moved", "message": hv.MOVED_MESSAGE}


def _assert_moved(resp):
    body = hv.body_of(resp)
    assert (resp.status_code, body) == (409, MOVED_BODY), \
        "应为 409 且体逐字为 %r，实际 %d %r" % (MOVED_BODY, resp.status_code, body)


@pytest.mark.parametrize("content", [hv.MARK_CLAUDE, hv.MARK_PENDING, hv.MARK_GARBAGE],
                         ids=["1_标记去向claude", "2_标记去向pending", "3_标记内容是乱码"])
def test_启用的bot有迁出标记_notify_voice_call回409_moved_网关没收到注入(w, content):
    gw = w.gateway()
    w.bot(gw=gw)
    w.moved(content=content)
    _assert_moved(w.notify(hv.voice_body()))
    assert gw.requests == [], "有迁出标记却去找了网关：%r" % gw.requests


def test_4_停用的bot有迁出标记_回409_moved而不是stopped_网关没收到注入(w):
    gw = w.gateway()
    w.bot(gw=gw, enabled=False)
    w.moved()
    _assert_moved(w.notify(hv.voice_body()))
    assert gw.requests == [], "有迁出标记却去找了网关：%r" % gw.requests


def test_5_回归_停用的bot没有标记_回409_stopped(w):
    gw = w.gateway()
    w.bot(gw=gw, enabled=False)
    hv.expect_error(w.notify(hv.voice_body()), 409, "stopped", hv.STOPPED)
    assert gw.requests == []


def test_6_回归_无标记_启用_网关正常_回200_delivered_网关收到一次(w):
    gw = w.gateway()
    w.bot(gw=gw)
    body = hv.expect_ok(w.notify(hv.voice_body()))
    assert body == {"ok": True, "status": "delivered"}
    assert len(gw.posts()) == 1, "应恰好投给网关一次，实际 %d 次" % len(gw.posts())


def _group_turn_body():
    return {"source": "group_turn", "text": "群里最近的对话：\n小B：今天好热\n（上面是刚才的聊天，你可以按自己的来。）",
            "key": "group-turn:%s:42" % hv.GROUP, "chat_id": hv.GROUP}


def _user_moment_body():
    return {"source": "user_moment", "text": "用户发了一条动态", "key": "user-moment:harden-1"}


@pytest.mark.parametrize("make_body", [_group_turn_body, _user_moment_body], ids=["7_group_turn", "8_user_moment"])
def test_有标记时其他来源行为与无标记完全相同_不回moved(w, make_body):
    # 两只 bot 配置一样，只有 BOT 有标记，OTHER_BOT 没有；同一个请求体的结果必须一样
    gw_marked, gw_plain = w.gateway(), w.gateway()
    w.bot(hv.BOT, gw=gw_marked, groups=[hv.GROUP])
    w.bot(hv.OTHER_BOT, gw=gw_plain, groups=[hv.GROUP])
    w.moved(hv.BOT)
    plain = w.notify(make_body(), hv.OTHER_BOT)
    marked = w.notify(make_body(), hv.BOT)
    plain_body, marked_body = hv.body_of(plain), hv.body_of(marked)
    assert (plain.status_code, plain_body.get("code")) != (409, "moved"), "对照组不该回 moved：%r" % plain_body
    assert (marked.status_code, marked_body) == (plain.status_code, plain_body), \
        "有标记的结果应与无标记相同 %d %r，实际 %d %r" % (plain.status_code, plain_body, marked.status_code, marked_body)
    assert marked_body.get("ok") is True and marked_body.get("status") == "delivered", marked_body
    assert len(gw_marked.posts()) == 1 and len(gw_plain.posts()) == 1, \
        "两边都应投给各自的网关一次：%d / %d" % (len(gw_marked.posts()), len(gw_plain.posts()))


fifo_only = pytest.mark.skipif(sys.platform == "win32", reason="Windows 没有 os.mkfifo")


@fifo_only
def test_13_标记位置是FIFO_列bot在5秒内返回_这只bot的moved_to为pending(w):
    w.bot(enabled=False)
    w.moved_fifo()
    resp = hv.call_with_deadline(lambda: w.call("GET", hv.BOTS), 5, "GET /adapter/v1/bots")
    body = hv.expect_ok(resp)
    rows = {r["bot_id"]: r for r in body["bots"]}
    assert hv.BOT in rows, "列表里没有这只 bot：%r" % sorted(rows)
    assert rows[hv.BOT]["moved_to"] == "pending", "FIFO 标记应按有标记处理（pending），实际 %r" % rows[hv.BOT]["moved_to"]


@fifo_only
def test_14_标记位置是FIFO_启用在5秒内回409_moved(w):
    w.bot(enabled=False)
    w.moved_fifo()
    resp = hv.call_with_deadline(lambda: w.call("POST", hv.enabled_url(hv.BOT), {"enabled": True}),
                                 5, "POST /bots/{id}/enabled")
    hv.expect_error(resp, 409, "moved")
