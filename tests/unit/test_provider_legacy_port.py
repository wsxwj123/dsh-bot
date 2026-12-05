# -*- coding: utf-8 -*-
"""旧 provider 链剩下的读路径（aux_llm 用）那几个模块自身的回归。

两块：① 路径解析的默认值与 env 覆盖（默认必须指向**旧仓**那份）；
② provider_config 的读入口（全部落 tmp_path，绝不碰旧仓/机主真实文件）。

legacy-stack-removal 批 1 把两个模块原地瘦身到只剩 aux_llm 读路径，测写入口、bot 绑定、
channels 发现的用例随之删除；批 3b 删掉了 8765 管理台和旧 provider 面板的文件，原来量
「管理台已经不再提供这一套」的第 ③ 块随之删除（那些路由与文件已不存在，改由
test_legacy_removed_contract.py 盯着它们不再出现）。

不联网、不起 HTTP、不发探针。
"""
import os
import sys
from pathlib import Path

import pytest

_ROOT = Path(__file__).resolve().parents[2]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

import legacy_config_loader as lcl        # noqa: E402
import provider_config as pc              # noqa: E402
import provider_paths                     # noqa: E402


@pytest.fixture
def legacy_env(monkeypatch, tmp_path):
    """把旧 provider 链的落点全部钉到 tmp_path（清单 / yml 根 / channels 根 / 代理运行目录）。

    与 provider_config 的「接缝成组」约定一致地设置三个接缝；代理运行目录也照旧隔离，
    任何还会读它的代码都碰不到真实位置。
    """
    root = tmp_path / "legacy"
    configs = root / "configs"
    channels = tmp_path / "channels"
    proxy_dir = tmp_path / "proxy"
    bot_dir = channels / "chanbot"
    (bot_dir / ".claude").mkdir(parents=True)
    configs.mkdir(parents=True)
    proxy_dir.mkdir()
    (configs / "chanbot.yml").write_text(
        "bot_channel_path: %s\nchat_id: '1'\ndisplay_name: 测试\n" % bot_dir,
        encoding="utf-8")
    monkeypatch.setenv("CLAUDEBOT_CONFIG_DIR", str(configs))
    monkeypatch.setenv("CLAUDEBOT_CHANNELS_ROOT", str(channels))
    monkeypatch.setenv("CLAUDEBOT_PROVIDER_PATH", str(configs / "providers.json"))
    monkeypatch.setenv("CLAUDEBOT_PROXY_DIR", str(proxy_dir))
    monkeypatch.setenv("CLAUDEBOT_PROXY_LAUNCHCTL", "off")
    # 模块级常量是导入期快照（与生产一致），测试里显式对齐
    monkeypatch.setattr(pc, "PROVIDERS_PATH", str(configs / "providers.json"))
    return {"configs": configs, "channels": channels, "bot_dir": bot_dir,
            "providers": configs / "providers.json", "proxy_dir": proxy_dir}


# ── ① 路径解析 ─────────────────────────────────────────────────────────────

def test_default_providers_path_points_into_legacy_repo(monkeypatch):
    monkeypatch.delenv("CLAUDEBOT_PROVIDER_PATH", raising=False)
    monkeypatch.delenv(provider_paths.LEGACY_ROOT_ENV, raising=False)
    assert provider_paths.default_providers_path() == os.path.join(
        os.path.expanduser("~/claudebotlife"), "configs", "providers.json")


def test_providers_path_env_overrides(monkeypatch, tmp_path):
    p = str(tmp_path / "x.json")
    monkeypatch.setenv("CLAUDEBOT_PROVIDER_PATH", p)
    assert provider_paths.default_providers_path() == p


def test_provider_config_constant_follows_default_rule():
    """清单落点（导入期常量）与运行期公式同源：外部设了接缝时两者读到同一值。"""
    assert pc.PROVIDERS_PATH == provider_paths.default_providers_path()


def test_legacy_config_loader_defaults(monkeypatch):
    monkeypatch.delenv("CLAUDEBOT_CONFIG_DIR", raising=False)
    assert lcl.config_dir() == os.path.join(provider_paths.legacy_root(), "configs")


# ── ② 读入口 ─────────────────────────────────────────────────────────────

def test_load_providers_missing_file_is_empty(legacy_env):
    assert pc.load_providers() == {"providers": [], "bindings": {}}


def test_load_providers_corrupt_raises(legacy_env):
    legacy_env["providers"].write_text("{not json", encoding="utf-8")
    with pytest.raises(pc.ProvidersCorrupt):
        pc.load_providers()
