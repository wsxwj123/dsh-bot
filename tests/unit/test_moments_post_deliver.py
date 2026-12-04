# -*- coding: utf-8 -*-
"""``moments.post`` 里投递函数的直接用例（批 1 从 moments/web.py 原样搬来的那份）。

- ``_ensure_worker_alive``：停用的 bot 不拉起，一个请求都不发；
- ``_deliver_dsh``：网关在跑就交给网关、返回网关的结果；网关投递抛错也算"已交给网关"，
  不回落写旧 inbox；网关不在跑返回 False，由调用方写 inbox。

网关客户端与 HTTP 出口一律换成替身，socket 拦死，不连网络。
"""
import socket

import pytest

import gateway_client
from moments import post


class _Recorder:
    def __init__(self):
        self.reqs = []

    def __call__(self, req, *a, **k):
        self.reqs.append(req)
        raise AssertionError("不该发出拉起请求")


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    home = tmp_path / "home"
    for d in (home, tmp_path / "configs-legacy", tmp_path / "configs-dsh"):
        d.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("HUB_CONFIGS_DIR", str(tmp_path / "configs-legacy"))
    monkeypatch.setenv("HUB_CONFIGS_DSH_DIR", str(tmp_path / "configs-dsh"))

    def _no_net(sock, addr):
        raise AssertionError("用例不允许真连网络：%r" % (addr,))
    monkeypatch.setattr(socket.socket, "connect", _no_net)


# ---------------------------------------------------------------- _ensure_worker_alive

def test_ensure_worker_停用bot_零请求_打stopped_skip(monkeypatch, tmp_path, capsys):
    rec = _Recorder()
    monkeypatch.setattr(post, "_urlopen", rec)
    monkeypatch.setattr(post.config_sources, "is_running", lambda bot_id: False)
    monkeypatch.setattr(post, "_bot_port", lambda bot_id, cfg=None: 18999)

    assert post._ensure_worker_alive("lili", "77", str(tmp_path)) is None

    assert rec.reqs == []
    assert "lili stopped, skip" in capsys.readouterr().err


# ---------------------------------------------------------------- _deliver_dsh

def _gateway(monkeypatch, *, available, inject):
    calls = []
    monkeypatch.setattr(gateway_client, "available", lambda bot_dir: available)
    monkeypatch.setattr(gateway_client, "for_dsh", lambda text: "DSH:" + text)

    def _inject(*args):
        calls.append(args)
        return inject(*args)
    monkeypatch.setattr(gateway_client, "inject", _inject)
    return calls


@pytest.mark.parametrize("result", [True, False])
def test_deliver_dsh_网关在跑_交给inject并原样返回其结果(monkeypatch, result):
    calls = _gateway(monkeypatch, available=True, inject=lambda *a: result)

    assert post._deliver_dsh("/ch", "77", "配图", "moment_image", "k1") is result
    assert calls == [("/ch", "77", "DSH:配图", "moment_image", "k1")]


def test_deliver_dsh_网关不在跑_返回False且不调inject(monkeypatch):
    calls = _gateway(monkeypatch, available=False, inject=lambda *a: True)

    assert post._deliver_dsh("/ch", "77", "配图", "moment_image", "k1") is False
    assert calls == []


def test_deliver_dsh_inject抛错_返回True_日志只记类名(monkeypatch, capsys):
    def boom(*a):
        raise RuntimeError("secret-detail-should-not-leak")
    _gateway(monkeypatch, available=True, inject=boom)

    assert post._deliver_dsh("/ch", "77", "配图", "moment_image", "k1") is True
    err = capsys.readouterr().err
    assert "RuntimeError" in err and "secret-detail-should-not-leak" not in err


def test_配图投递_inject抛错_不写inbox也不拉起worker(monkeypatch, tmp_path):
    """经 _write_moment_image 走一遍：网关投递失败不回落写旧 inbox。"""
    def boom(*a):
        raise OSError("down")
    calls = _gateway(monkeypatch, available=True, inject=boom)
    rec = _Recorder()
    monkeypatch.setattr(post, "_urlopen", rec)
    ch = tmp_path / "ch"
    cfg = {"id": "gwbot", "bot_channel_path": str(ch), "chat_id": "77"}

    assert post._write_moment_image("gwbot", cfg, 9, "配图的正文", "public") == "gateway"

    assert len(calls) == 1
    assert list((ch / "chats" / "77" / "inbox").glob("moment-image-*.json")) == []
    assert rec.reqs == []
