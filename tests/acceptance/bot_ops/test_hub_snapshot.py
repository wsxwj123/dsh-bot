# -*- coding: utf-8 -*-
"""17990 页面名单输出快照（legacy-stack-removal 行为清单第 3 条）。

第 3 条要求：页面名单里的 `/hub/bots`、`/hub/addbot`、`/hub/dsh-model`、`/hub/params` 及其
`/hub/api/*` 接口返回不变。原先靠「与 8765 逐字比对」守，8765 下线后没有对照物，所以在删旧栈之前
把 17990 当前的输出冻结成仓内快照（`snapshots/hub/` 下每个请求一份），之后逐字比对。

怎么跑：
- 默认只比对，绝不写文件；
- `UPDATE_HUB_SNAPSHOT=1` 时把当前输出写进快照文件（重新生成），再照常比对一遍。

固定的假数据：一只在跑的假 bot（`botalpha`，显示名固定，心跳 pid 4242），它的假网关照
adapter_util 的 `model_reply` 应答（供应商清单固定，思考强度固定为 high）；`HUB_CONFIGS_DIR` 下
一份固定的 `_global.yml` 和一份修改时间固定的备份；平台固定为 macOS；启动项管理程序是假件。

归一化：没有。删除前实测（UPDATE_HUB_SNAPSHOT=1 连生成两次逐字节相同，默认比对连跑两次全绿）
这 15 个响应里不含每次运行都会变的内容：没有临时目录路径、没有假网关的随机端口、没有时间戳或随机令牌
（`/hub/api/params/raw` 的 version 由文件修改时间与大小拼成，夹具已把修改时间钉成固定值）。
所以快照逐字节比对，一处都不替换。万一以后响应里冒出临时目录或假网关端口，`_assert_clean` 先红，
提示的是"输出里多了每次会变的东西"，不会被当成普通的快照不一致。
快照写入与比对前还要断言：不含 adapter_util 的任何假密钥与聊天号、本次的适配器令牌、真实家目录。
"""
import os
from pathlib import Path

import pytest

from . import adapter_util as au

SNAP_DIR = Path(__file__).resolve().parent / "snapshots" / "hub"
UPDATE = os.environ.get("UPDATE_HUB_SNAPSHOT") == "1"

BOT = "botalpha"
BOT_NAME = "快照阿尔法"
GHOST_JOB = "deadbeef"

#: 被冻结的请求：(快照文件名, 路径)。四个页面 + `_HUB_ROUTES` 里全部 GET 接口（含 templates）。
REQUESTS = [
    ("page_bots", "/hub/bots"),
    ("page_addbot", "/hub/addbot"),
    ("page_dsh_model", "/hub/dsh-model"),
    ("page_params", "/hub/params"),
    ("api_bots", "/hub/api/bots"),
    ("api_bots_templates", "/hub/api/bots/templates"),
    ("api_bots_restart_job_unknown", "/hub/api/bots/restart/%s" % GHOST_JOB),
    ("api_bots_edit", "/hub/api/bots/%s/edit" % BOT),
    ("api_dsh_model", "/hub/api/dsh-model"),
    ("api_dsh_model_effort", "/hub/api/dsh-model/%s/effort" % BOT),
    ("api_oauth_accounts", "/hub/api/oauth/accounts"),
    ("api_oauth_status", "/hub/api/oauth/status"),
    ("api_params", "/hub/api/params"),
    ("api_params_raw", "/hub/api/params/raw"),
    ("api_params_backups", "/hub/api/params/backups"),
]

#: HUB_CONFIGS_DIR 下的 `_global.yml`（全是编的）
GLOBAL_YML = (
    "# 快照用的固定全局参数\n"
    "user_display_name: 快照用户\n"
    "max_calls_per_5h: 40\n"
    "moments:\n"
    "  enabled: true\n"
    "jiwen:\n"
    "  rates:\n"
    "    connection_per_min: 0.001\n"
)
BACKUP_ID = "20200101-000000"
FIXED_MTIME = 1600000000


@pytest.fixture
def frozen(web_client, sandbox, launchctl, heartbeat, as_darwin):
    """摆好固定假数据，返回 (客户端, 假网关)。"""
    env = au.AdapterEnv(sandbox, None, launchctl, heartbeat)
    gw = env.model_gateway(effort="high")
    env.running_bot(BOT, gw, display_name=BOT_NAME)
    g = sandbox.legacy_cfg / "_global.yml"
    g.write_text(GLOBAL_YML, encoding="utf-8")
    bak = sandbox.legacy_cfg / ("_global.yml.bak." + BACKUP_ID)
    bak.write_text(GLOBAL_YML.replace("40", "30"), encoding="utf-8")
    for p in (g, bak):
        p.chmod(0o600)
        os.utime(str(p), (FIXED_MTIME, FIXED_MTIME))
    yield web_client, gw
    env.close()


def _render(resp):
    """快照文件的内容：状态码、Content-Type 各一行，空一行，然后是响应体原文（不做任何替换）。"""
    return "status: %d\ncontent-type: %s\n\n%s" % (
        resp.status_code, resp.headers.get("Content-Type"), resp.get_data(as_text=True))


def _assert_clean(text, token, tmp, gw_port):
    """公开仓：不许有假密钥、令牌、真实家目录；也不许有每次运行都会变的临时目录与假网关端口。"""
    leaks = dict(au.SECRETS, 本次适配器令牌=token)
    for label, secret in leaks.items():
        assert secret not in text, "快照里出现了%s" % label
    home = au._real_home()
    if home is not None:
        assert str(home) not in text, "快照里出现了真实家目录"
    for t in {str(tmp), os.path.realpath(str(tmp))}:
        assert t not in text, "输出里出现了本次的临时目录（每次运行都不同），快照没法逐字比"
    assert "127.0.0.1:%d" % gw_port not in text, "输出里出现了假网关的随机端口，快照没法逐字比"


@pytest.mark.parametrize("name,path", REQUESTS, ids=[r[1] for r in REQUESTS])
def test_17990页面名单GET输出_与删旧栈前冻结的快照逐字一致(frozen, sandbox, name, path):
    client, gw = frozen
    resp = client.get(path)
    got = _render(resp)
    _assert_clean(got, client.token, sandbox.tmp, gw.port)
    snap = SNAP_DIR / (name + ".txt")
    if UPDATE:
        SNAP_DIR.mkdir(parents=True, exist_ok=True)
        snap.write_bytes(got.encode("utf-8"))
    assert snap.is_file(), "缺快照 %s：用 UPDATE_HUB_SNAPSHOT=1 生成" % snap.name
    want = snap.read_bytes().decode("utf-8")   # 按字节读，不做换行符转换
    assert got == want, "GET %s 的输出与快照 %s 不一致（状态、Content-Type 或响应体变了）" % (path, snap.name)
