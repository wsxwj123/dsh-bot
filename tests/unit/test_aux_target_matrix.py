# -*- coding: utf-8 -*-
"""``claude_cli._aux_target()`` 的假配置矩阵（legacy-stack-removal 批 1，风险 R1 的回归闸）。

``legacy_config_loader`` / ``provider_config`` 原地瘦身后，aux_llm 的直连与四种回退原因必须
与瘦身前逐例一致：``_aux_target`` 对任何异常都静默回退，供应商被换掉也不会报错，只能靠这张表钉住。

每例在独立子进程里跑（两个模块的落点与接缝闸都在导入期定），HOME、旧仓根、配置目录全在
tmp_path，环境里所有 ``CLAUDEBOT_*`` 先清掉再按用例设置，不读任何真实配置。
期望值取自瘦身前代码（提交 1950437）在同一矩阵下的实际输出。
"""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

_ROOT = Path(__file__).resolve().parents[2]

_G_OK = "aux_llm:\n  provider_id: p1\n  model: m1\n"
_P1 = {"providers": [{"id": "p1", "base_url": "https://x.test", "api_key": "k", "models": ["m1"]}]}
_NO_CONFIG = [None, "", "", "no_config"]
_MISSING = [None, "", "", "provider_missing"]
_OK_OPENAI = ["p1", "m1", "openai", ""]

# (用例名, _global.yml 内容, providers.json 内容, 接缝模式, 期望 [entry.id, model, protocol, reason])
CASES = [
    ("no_global", None, None, "", _NO_CONFIG),
    ("empty_block", "aux_llm: {}\n", None, "", _NO_CONFIG),
    ("pid_empty", "aux_llm:\n  provider_id: ''\n  model: m1\n", None, "",
     [None, "", "", "provider_id_empty"]),
    ("no_providers_file", _G_OK, None, "", _MISSING),
    ("corrupt_json", _G_OK, "{not json", "", _MISSING),
    ("missing_entry", _G_OK,
     {"providers": [{"id": "p2", "base_url": "https://x.test", "api_key": "k", "models": ["m1"]}]},
     "", _MISSING),
    ("no_key", _G_OK, {"providers": [{"id": "p1", "base_url": "https://x.test", "models": ["m1"]}]},
     "", _MISSING),
    ("model_missing", _G_OK,
     {"providers": [{"id": "p1", "base_url": "https://x.test", "api_key": "k", "models": ["m2"]}]},
     "", [None, "", "", "model_missing"]),
    ("ok_openai", _G_OK,
     {"providers": [{"id": "p1", "base_url": "https://x.test/v1", "api_key": "k",
                     "models": [{"id": "m1"}]}]},
     "", _OK_OPENAI),
    ("ok_anthropic_path", _G_OK,
     {"providers": [{"id": "p1", "base_url": "https://x.test/anthropic", "api_key": "k",
                     "models": ["m1"]}]},
     "", ["p1", "m1", "anthropic", ""]),
    ("ok_explicit_proto", _G_OK,
     {"providers": [{"id": "p1", "base_url": "https://x.test", "api_key": "k",
                     "protocol": " Anthropic ", "models": ["m1"]}]},
     "", ["p1", "m1", "anthropic", ""]),
    # 新接缝只设一半：provider_config 导入期抛 SeamsNotConfigured，_aux_target 回 provider_missing
    ("partial_seam", _G_OK, _P1, "only_provider_path", _MISSING),
    ("full_seams", _G_OK, _P1, "full", _OK_OPENAI),
    # 只设既有的 CLAUDEBOT_CONFIG_DIR：导入放行，_global.yml 从那里读，清单仍走旧仓根
    ("config_dir_only", _G_OK, _P1, "config_dir", _OK_OPENAI),
    # 只设 CLAUDEBOT_GLOBAL_CFG：aux_llm 从它指的文件读；旧仓默认位置那份是空块，读错就会回 no_config
    ("global_cfg_only", _G_OK, _P1, "global_cfg", _OK_OPENAI),
]

_PROBE = (
    "import json, sys; sys.path.insert(0, sys.argv[1]); import claude_cli; "
    "e, m, p, r = claude_cli._aux_target(); "
    "print(json.dumps([e.get('id') if e else None, m, p, r]))"
)


@pytest.mark.parametrize("name,global_yml,providers,mode,expected", CASES, ids=[c[0] for c in CASES])
def test_aux_target_矩阵与瘦身前一致(tmp_path, name, global_yml, providers, mode, expected):
    home = tmp_path / "home"
    legacy = tmp_path / "legacy"
    cfg = legacy / "configs"
    for d in (home, cfg):
        d.mkdir(parents=True)

    env = {k: v for k, v in os.environ.items() if not k.startswith("CLAUDEBOT_")}
    env.update(HOME=str(home), USERPROFILE=str(home), CLAUDEBOT_LEGACY_ROOT=str(legacy),
               PYTHONDONTWRITEBYTECODE="1")

    global_path = cfg / "_global.yml"
    providers_path = cfg / "providers.json"
    if mode == "config_dir":
        alt = tmp_path / "alt"
        alt.mkdir()
        global_path = alt / "_global.yml"
        env["CLAUDEBOT_CONFIG_DIR"] = str(alt)
    elif mode == "global_cfg":
        (cfg / "_global.yml").write_text("aux_llm: {}\n", encoding="utf-8")
        alt = tmp_path / "g"
        alt.mkdir()
        global_path = alt / "custom.yml"
        env["CLAUDEBOT_GLOBAL_CFG"] = str(global_path)
    elif mode == "only_provider_path":
        env["CLAUDEBOT_PROVIDER_PATH"] = str(providers_path)
    elif mode == "full":
        env.update(CLAUDEBOT_PROVIDER_PATH=str(providers_path), CLAUDEBOT_CONFIG_DIR=str(cfg),
                   CLAUDEBOT_CHANNELS_ROOT=str(tmp_path / "ch"))

    if global_yml is not None:
        global_path.write_text(global_yml, encoding="utf-8")
    if providers is not None:
        providers_path.write_text(
            providers if isinstance(providers, str) else json.dumps(providers), encoding="utf-8")

    r = subprocess.run([sys.executable, "-I", "-c", _PROBE, str(_ROOT)], env=env, cwd=str(tmp_path),
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
    assert json.loads(r.stdout.strip().splitlines()[-1]) == expected, (name, r.stdout, r.stderr)
