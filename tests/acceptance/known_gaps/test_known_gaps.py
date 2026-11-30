# -*- coding: utf-8 -*-
"""known-gaps 验收：新建时「落盘后、启动前端口被别人占」要拒绝；关系文件损坏要备份。

依据只有 .devflow/known-gaps-接口.md 的行为清单（用例名里的“清单N”对应清单编号），不读实现。

「落盘之后端口被占」的做法：A 段校验（端口空闲）通过后，请求会去问一次假 getMe；
假 getMe 记录请求的列表（telegram.hits）被换成一个「被追加时就去监听目标端口」的列表，
于是端口在校验之后、落盘与启动之前被一个本机监听 socket 占住。
"""
import glob
import json
import os
import socket

import pytest

from bot_ops import adapter_util as au
from bot_ops import botops_util as u


# ------------------------------------------------------------ 公共小件

class _BindOnHit(list):
    """被追加第一条记录时，在 127.0.0.1:port 上开始监听（模拟别的进程抢占）。"""

    def __init__(self, port):
        super().__init__()
        self.port = port
        self.sock = None

    def append(self, item):
        if self.sock is None:
            s = socket.socket()
            s.bind(("127.0.0.1", self.port))
            s.listen(5)
            self.sock = s
        super().append(item)

    def close(self):
        if self.sock is not None:
            self.sock.close()
            self.sock = None


@pytest.fixture
def grab_port_after_getme(telegram):
    """返回 arm(port)：之后假 getMe 被问到时，port 被本机另一个 socket 监听。"""
    made = []

    def arm(port):
        binder = _BindOnHit(port)
        telegram.hits = binder
        made.append(binder)
        return binder

    yield arm
    for b in made:
        b.close()


@pytest.fixture
def life_dir(sandbox, monkeypatch):
    d = sandbox.dsh_home / "life"
    monkeypatch.setenv("DSH_CONSOLE_LIFE_DIR", str(d))
    return d


HUB_ID = "xiaoyu"
ADP_ID = "botnew"


def _hub_body(port):
    return {"bot_id": HUB_ID, "telegram_token": u.FAKE_TOKEN, "dispatcher_port": port,
            "chat_id": 123456789, "display_name": "小雨", "persona_text": "我是小雨的人设正文。"}


def _adp_body(port=None):
    body = {"bot_id": ADP_ID, "telegram_token": au.NEW_TG_TOKEN, "chat_id": au.NEW_CHAT}
    if port is not None:
        body["port"] = port
    return body


def _arm_hub_ok(bun, telegram, launchctl, heartbeat):
    telegram.mode = "ok"
    bun.expect(exit=0).expect(exit=0)
    launchctl.set_default(installed=True, running=True, pid=4242)
    heartbeat.tick(HUB_ID, pid=4242)


# ------------------------------------------------------------ 清单 1 ~ 4：新建的端口复查

def test_清单1_新建页_落盘前端口被别人监听_409_port_in_use_且什么都不留(
        client, sandbox, bun, telegram, launchctl, as_darwin, life_dir,
        grab_port_after_getme):
    # 被拒路径走不到心跳等待，这里不启动心跳 ticker（它会往 bots/<id>/state/heartbeat 写，自己建出 bot 目录）
    telegram.mode = "ok"
    bun.expect(exit=0).expect(exit=0)
    launchctl.set_default(installed=True, running=True, pid=4242)
    port = u.free_port()
    binder = grab_port_after_getme(port)
    r = client.post("/hub/api/bots", json=_hub_body(port))
    assert binder.sock is not None, "测试夹具没把端口占上（假 getMe 没被问到）"
    assert r.status_code == 409, r.get_json()
    assert r.get_json()["error"] == "port_in_use", r.get_json()
    assert not os.path.lexists(str(sandbox.dsh_cfg / ("%s.yml" % HUB_ID))), "被拒了还留着配置 yml"
    assert not os.path.lexists(str(sandbox.dsh_home / "bots" / HUB_ID)), "被拒了还留着 bot 目录"
    assert not os.path.lexists(str(life_dir / ("%s.yml" % HUB_ID))), "被拒了还留着生活设定文件"
    assert bun.calls() == [], "被拒了还去装了启动项"


def test_清单2_适配服务新建_落盘前端口被别人监听_4xx拒绝_message点明端口与其它进程_且什么都不留(
        adapter, bun, telegram, life_dir, grab_port_after_getme):
    sb = adapter.sandbox
    port = au.free_port()
    binder = grab_port_after_getme(port)
    resp = adapter.call("POST", au.BOTS, _adp_body(port))
    assert binder.sock is not None, "测试夹具没把端口占上（假 getMe 没被问到）"
    body = au.body_of(resp)
    assert 400 <= resp.status_code < 500, (resp.status_code, body)
    assert body.get("ok") is False, body
    msg = body.get("message")
    assert isinstance(msg, str) and "端口" in msg and "其它进程" in msg, body
    assert not os.path.lexists(str(sb.dsh_cfg / ("%s.yml" % ADP_ID))), "被拒了还留着配置 yml"
    assert not os.path.lexists(str(sb.dsh_home / "bots" / ADP_ID)), "被拒了还留着 bot 目录"
    assert not os.path.lexists(str(life_dir / ("%s.yml" % ADP_ID))), "被拒了还留着生活设定文件"
    assert bun.calls() == [], "被拒了还去装了启动项"


def test_清单3_新建页_端口全程空闲_201成功(
        client, sandbox, bun, telegram, launchctl, heartbeat, as_darwin):
    _arm_hub_ok(bun, telegram, launchctl, heartbeat)
    r = client.post("/hub/api/bots", json=_hub_body(u.free_port()))
    assert r.status_code == 201, r.get_json()
    assert r.get_json()["ok"] is True
    assert (sandbox.dsh_cfg / ("%s.yml" % HUB_ID)).is_file()
    assert (sandbox.dsh_home / "bots" / HUB_ID / "channel").is_dir()


def test_清单4_适配服务新建_端口全程空闲_成功(adapter, bun, telegram):
    port = au.free_port()
    got = adapter.ok(adapter.call("POST", au.BOTS, _adp_body(port)))
    assert got["bot_id"] == ADP_ID, got
    assert (adapter.sandbox.dsh_cfg / ("%s.yml" % ADP_ID)).is_file()
    assert (adapter.sandbox.dsh_home / "bots" / ADP_ID / "channel").is_dir()


# ------------------------------------------------------------ 清单 5 ~ 10：关系文件损坏备份

PROFILE = "established"


def _rel():
    import relationship
    return relationship


def _corrupt_files(d):
    return sorted(glob.glob(os.path.join(str(d), "relationship.json.corrupt-*")))


def _write(d, data):
    os.makedirs(str(d), exist_ok=True)
    with open(os.path.join(str(d), "relationship.json"), "wb") as f:
        f.write(data)


def _default_for(tmp_path, profile=PROFILE):
    """load 对「文件不存在」给同一 profile 的返回。"""
    empty = tmp_path / "empty-bot"
    empty.mkdir()
    return _rel().load(str(empty), profile)


def test_清单5_load_坏JSON_返回默认值_原文件逐字节备份_原名消失(tmp_path):
    bot = tmp_path / "bot"
    raw = "{坏的json".encode("utf-8")
    _write(bot, raw)
    default = _default_for(tmp_path)
    got = _rel().load(str(bot), PROFILE)
    assert got == default
    backups = _corrupt_files(bot)
    assert len(backups) == 1, os.listdir(str(bot))
    assert os.path.dirname(backups[0]) == str(bot)
    with open(backups[0], "rb") as f:
        assert f.read() == raw
    assert not os.path.exists(str(bot / "relationship.json")), "坏文件原名还在"


@pytest.mark.parametrize("raw", [b"[1,2]", b"null", b"42", b""],
                         ids=["数组", "null", "数字", "空文件"])
def test_清单6_load_合法JSON但不是对象或为空_同坏JSON的处理(tmp_path, raw):
    bot = tmp_path / "bot"
    _write(bot, raw)
    default = _default_for(tmp_path)
    got = _rel().load(str(bot), PROFILE)
    assert got == default
    backups = _corrupt_files(bot)
    assert len(backups) == 1, os.listdir(str(bot))
    with open(backups[0], "rb") as f:
        assert f.read() == raw
    assert not os.path.exists(str(bot / "relationship.json"))


def test_清单7_load_文件不存在_返回默认值_不产生任何备份(tmp_path):
    bot = tmp_path / "bot"
    bot.mkdir()
    got = _rel().load(str(bot), PROFILE)
    assert got == _default_for(tmp_path)
    assert _corrupt_files(bot) == []
    assert [n for n in os.listdir(str(bot)) if ".corrupt-" in n] == []


def test_清单8_load_合法文件_返回对应值_不产生备份(tmp_path):
    bot = tmp_path / "bot"
    _write(bot, json.dumps({"affection": 70, "trust": 60, "desire": 10, "energy": 80}).encode("utf-8"))
    got = _rel().load(str(bot), PROFILE)
    assert got.get("affection") == 70, got
    assert got.get("trust") == 60, got
    assert _corrupt_files(bot) == []
    assert os.path.exists(str(bot / "relationship.json"))


def test_清单9_load_同一秒内连续两次坏文件_两份备份不同名_第一份不被覆盖(tmp_path):
    bot = tmp_path / "bot"
    first, second = "{第一份坏".encode("utf-8"), "{第二份坏".encode("utf-8")
    _write(bot, first)
    _rel().load(str(bot), PROFILE)
    _write(bot, second)
    _rel().load(str(bot), PROFILE)
    backups = _corrupt_files(bot)
    assert len(backups) == 2, os.listdir(str(bot))
    contents = []
    for p in backups:
        with open(p, "rb") as f:
            contents.append(f.read())
    assert sorted(contents) == sorted([first, second]), contents


def test_清单10_坏文件load之后再save_新文件是合法JSON对象_备份内容不变(tmp_path):
    bot = tmp_path / "bot"
    raw = "{坏的json".encode("utf-8")
    _write(bot, raw)
    stats = _rel().load(str(bot), PROFILE)
    stats = dict(stats)
    stats["affection"] = 33
    _rel().save(str(bot), stats)
    with open(str(bot / "relationship.json"), "rb") as f:
        data = json.loads(f.read().decode("utf-8"))
    assert isinstance(data, dict)
    assert data.get("affection") == 33, data
    backups = _corrupt_files(bot)
    assert len(backups) == 1, os.listdir(str(bot))
    with open(backups[0], "rb") as f:
        assert f.read() == raw
