# -*- coding: utf-8 -*-
"""「行为不变」类条目的最小冒烟：第 1、2、3、4、9、15 条。完整回归由既有大套件负责。"""
import http.client
import json
import os
import signal
import socket
import subprocess
import sys
import time

import pytest

from .conftest import REPO_ROOT, SANDBOX_EXEC, sandbox_profile

TOKEN = "lsr-acceptance-token-0123456789"


# ---------------------------------------------------------------- 第 1 条

def test_1_网关入口main_ts_依赖全部能解析打包_退出0(world):
    out = world.tmp / "main-bundle.js"
    r = world.run([world.bun, "build", "gateway/src/main.ts", "--target", "bun", "--outfile", out], timeout=120)
    assert r.returncode == 0, "bun build 失败（退出码 %r）：\n%s" % (r.returncode, (r.stdout + r.stderr)[-1500:])
    assert out.is_file() and out.stat().st_size > 0


# ---------------------------------------------------------------- 第 2、3 条：17990 适配服务

def _free_port():
    s = socket.socket()
    try:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]
    finally:
        s.close()


def _get(port, path, auth):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        headers = {"Authorization": "Bearer " + TOKEN} if auth else {}
        conn.request("GET", path, headers=headers)
        resp = conn.getresponse()
        return resp.status, resp.read()
    finally:
        conn.close()


@pytest.fixture
def adapter(world):
    """在沙箱里起一个真实的 `python3 -m moments.adapter_service`，临时端口、临时令牌。"""
    port = _free_port()
    token_dir = world.tmp / "console-token"
    token_dir.mkdir(mode=0o700)
    token_path = token_dir / "adapter.token"
    token_path.write_text(TOKEN, encoding="utf-8")
    os.chmod(str(token_path), 0o600)
    env = dict(world.env)
    env.update({"DSH_CONSOLE_HOST": "127.0.0.1", "DSH_CONSOLE_PORT": str(port),
                "DSH_CONSOLE_TOKEN_FILE": str(token_path)})
    log_path = world.tmp / "adapter.log"
    log = open(str(log_path), "wb")
    proc = subprocess.Popen([SANDBOX_EXEC, "-p", sandbox_profile(), sys.executable, "-m", "moments.adapter_service"],
                            cwd=str(REPO_ROOT), env=env, stdin=subprocess.DEVNULL, stdout=log,
                            stderr=subprocess.STDOUT, start_new_session=True)
    try:
        deadline = time.time() + 20
        while True:
            if proc.poll() is not None:
                raise AssertionError("适配服务没起来就退出了（%r）：\n%s"
                                     % (proc.returncode, log_path.read_text("utf-8", "replace")[-2000:]))
            try:
                socket.create_connection(("127.0.0.1", port), timeout=0.5).close()
                break
            except OSError:
                if time.time() > deadline:
                    raise AssertionError("适配服务 20 秒内没有监听：\n%s"
                                         % log_path.read_text("utf-8", "replace")[-2000:])
                time.sleep(0.1)
        yield port
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait(timeout=5)
        log.close()


def test_2_适配接口meta_带令牌_200且backend为dsh_adapter为v1(adapter):
    status, body = _get(adapter, "/adapter/v1/meta", auth=True)
    assert status == 200, body[:500]
    data = json.loads(body)
    assert data["backend"] == "dsh"
    assert data["adapter"] == "v1"


def test_2_适配接口meta_不带令牌_401(adapter):
    status, _ = _get(adapter, "/adapter/v1/meta", auth=False)
    assert status == 401


def test_3_页面hub_bots_带令牌_200(adapter):
    status, body = _get(adapter, "/hub/bots", auth=True)
    assert status == 200, body[:500]


def test_3_页面hub_bots_不带令牌_401(adapter):
    status, _ = _get(adapter, "/hub/bots", auth=False)
    assert status == 401


# ---------------------------------------------------------------- 第 4 条

def test_4_run_logged跑jiwen_tick_输出进日志且退出码与直跑一致(world):
    log = world.tmp / "jiwen.log"
    direct = world.run([sys.executable, "jiwen/tick.py"], timeout=120)
    wrapped = world.run([sys.executable, "scripts/run_logged.py", log, "jiwen/tick.py"], timeout=120)
    assert "Traceback" not in direct.stdout + direct.stderr, (direct.stdout + direct.stderr)[-1500:]
    text = log.read_text(encoding="utf-8", errors="replace") if log.exists() else ""
    assert "[jiwen.tick]" in text, "日志里没有 jiwen.tick 的输出：\n%s" % text[-1500:]
    assert wrapped.returncode == direct.returncode


# ---------------------------------------------------------------- 第 9 条

KEPT_SCRIPTS = [
    "scripts/daily_wildcards.py", "memory/memory_compactor.py", "hang_situation.py",
    "scripts/moment_like.py", "scripts/moment_reply.py", "scripts/moment_set_image.py",
    "scripts/moment_delete_comment.py", "scripts/force_moment.py", "scripts/recent_moments.py",
    "scripts/bot_post_moment.py",
]


@pytest.mark.parametrize("script", KEPT_SCRIPTS)
def test_9_保留脚本_能完整加载_不缺依赖模块(world, script):
    code = ("import runpy, sys\n"
            "sys.argv = [%r]\n"
            "runpy.run_path(%r, run_name='lsr_smoke_not_main')\n"
            "print('LOADED')\n" % (script, script))
    r = world.run([sys.executable, "-c", code], timeout=60)
    assert r.returncode == 0 and r.stdout.strip().endswith("LOADED"), \
        "%s 加载失败（退出码 %r）：\n%s" % (script, r.returncode, r.stderr[-1500:])


# ---------------------------------------------------------------- 第 15 条

def test_15_setup_ts_bot_from_chenlulu_生成配置_退出0(world):
    r = world.run([world.bun, "gateway/scripts/setup.ts", "bot", "lsrbot", "--from", "channels/chenlulu"],
                  timeout=120)
    assert r.returncode == 0, "退出码 %r：\n%s" % (r.returncode, (r.stdout + r.stderr)[-1500:])
    cfg = world.dsh_cfg / "lsrbot.yml"
    assert cfg.is_file(), "没生成 %s" % cfg
    assert "id: lsrbot" in cfg.read_text(encoding="utf-8").splitlines()
