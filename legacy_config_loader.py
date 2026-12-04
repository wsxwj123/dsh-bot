"""旧仓 ``_global.yml`` 的只读入口（瘦身后只服务 ``claude_cli._aux_target`` 读 aux_llm）。

本仓根的 ``config_loader.py`` 是新系统那份（多根扫描、``life_config`` 合并、HUB_CONFIGS_DIR
接缝），读的是本仓 configs/；aux_llm 的落点在**旧仓**的 ``_global.yml``，两者不能互相顶替，
故本模块独立存在，消费方显式 ``import legacy_config_loader as config_loader``。
"""
import os

import yaml

import provider_paths

# 默认指向**旧仓**的 configs/；CLAUDEBOT_CONFIG_DIR 覆盖接缝不变。CONFIGS_DIR 仍可被测试 monkeypatch。
CONFIGS_DIR = os.path.join(provider_paths.legacy_root(), "configs")
GLOBAL_CFG_PATH = os.path.join(CONFIGS_DIR, "_global.yml")


def config_dir() -> str:
    """返回 bot 配置目录；支持公开测试/运维接缝 CLAUDEBOT_CONFIG_DIR。"""
    return os.environ.get("CLAUDEBOT_CONFIG_DIR") or CONFIGS_DIR


def global_cfg_path() -> str:
    """返回全局配置路径；支持公开测试/运维接缝 CLAUDEBOT_GLOBAL_CFG。"""
    global_cfg = os.environ.get("CLAUDEBOT_GLOBAL_CFG")
    if global_cfg:
        return global_cfg
    return os.path.join(config_dir(), "_global.yml")


def load_global() -> dict:
    path = global_cfg_path()
    if not os.path.exists(path):
        return {}
    with open(path) as f:
        return yaml.safe_load(f) or {}
