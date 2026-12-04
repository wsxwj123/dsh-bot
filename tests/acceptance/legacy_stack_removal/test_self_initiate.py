# -*- coding: utf-8 -*-
"""行为清单第 5、6 条：`scripts/self_initiate.py <bot> <chat>` 对停用 bot、对「启用但不是网关」bot 的行为。

bot 配置放在本用例的旧系统配置根（HUB_CONFIGS_DIR / CLAUDEBOT_CONFIG_DIR 同指一处），
新系统配置目录（HUB_CONFIGS_DSH_DIR）留空：这只 bot 不是新网关在跑的。
"""
import re
import select
import socket
import sys

import pytest

SCRIPT = "scripts/self_initiate.py"
CHAT = "123456"
LEGACY_PORT = 17801


def _legacy_bot(world, bot, enabled=True):
    channel = world.home / ".claude" / "channels" / bot
    (channel / "inbox").mkdir(parents=True)
    (world.legacy_cfg / ("%s.yml" % bot)).write_text(
        "id: %s\n"
        "display_name: 测试\n"
        "enabled: %s\n"
        "bot_channel_path: %s\n"
        'chat_id: "%s"\n' % (bot, "true" if enabled else "false", channel, CHAT),
        encoding="utf-8")
    return channel


def _run(world, bot, **kw):
    return world.run([sys.executable, SCRIPT, bot, CHAT], timeout=90, **kw)


def test_5_停用bot_打印skip_写last_退出0(world):
    _legacy_bot(world, "offbot", enabled=False)
    r = _run(world, "offbot")
    out = r.stdout + r.stderr
    assert r.returncode == 0, "退出码 %r\n%s" % (r.returncode, out[-1500:])
    assert any(line.startswith("skip: offbot") for line in out.splitlines()), out[-1500:]
    lasts = [p.name for p in world.tmp.rglob("offbot-%s.last" % CHAT)]
    assert lasts == ["offbot-%s.last" % CHAT], "没写 .last：%s" % lasts


def test_6_启用的非网关bot_stderr打印not_dsh跳过_退出0(world):
    _legacy_bot(world, "legbot")
    r = _run(world, "legbot")
    assert r.returncode == 0, "退出码 %r\nstderr=%s" % (r.returncode, r.stderr[-1500:])
    assert "skip: legbot 不是新网关在跑的 bot（not_dsh）" in r.stderr.splitlines(), \
        "stderr 里没有约定的跳过行：\n%s" % r.stderr[-1500:]


def test_6_非网关bot配置读取出异常_括号里是异常类名_退出0(world):
    channel = world.home / ".claude" / "channels" / "badbot"
    (channel / "inbox").mkdir(parents=True)
    (world.legacy_cfg / "badbot.yml").write_text("id: badbot\nenabled: [true\n  : : :\n", encoding="utf-8")
    r = _run(world, "badbot")
    assert r.returncode == 0, "退出码 %r\nstderr=%s" % (r.returncode, r.stderr[-1500:])
    pat = re.compile(r"^skip: badbot 不是新网关在跑的 bot（([A-Za-z_][A-Za-z0-9_]*)）$")
    hits = [m.group(1) for m in map(pat.match, r.stderr.splitlines()) if m]
    assert len(hits) == 1, "stderr 里没有一行符合约定格式：\n%s" % r.stderr[-1500:]


def test_6_启用的非网关bot_不往旧收件箱写任何文件(world):
    channel = _legacy_bot(world, "legbot")
    _run(world, "legbot")
    written = sorted(str(p.relative_to(world.home)) for p in (world.home / ".claude" / "channels").rglob("*")
                     if p.is_file() and "inbox" in p.parts)
    assert written == [], "往旧收件箱写了：%s" % written
    assert list((channel / "inbox").iterdir()) == []


def test_6_启用的非网关bot_不连17801(world):
    listener = socket.socket()
    try:
        listener.bind(("127.0.0.1", LEGACY_PORT))
    except OSError:
        listener.close()
        pytest.skip("本机 %d 已被占用，无法在不影响真实服务的前提下监听它" % LEGACY_PORT)
    try:
        listener.listen(8)
        listener.setblocking(False)
        _legacy_bot(world, "legbot")
        _run(world, "legbot", allow_local_ports=(LEGACY_PORT,))
        readable, _, _ = select.select([listener], [], [], 0.2)
        assert readable == [], "self_initiate 对非网关 bot 连了 %d" % LEGACY_PORT
    finally:
        listener.close()
