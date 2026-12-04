"""旧仓 ``providers.json`` 的只读入口（瘦身后只服务 ``claude_cli._aux_target``）。

保留：接缝成组判据（导入期 fail-closed）、清单落点 ``PROVIDERS_PATH``、``load_providers()``
与 ``_model_ids()``。旧 provider 面板的写入口、绑定、收敛器随 8765 一起下线。
"""
import json
import os

import provider_paths

# ── 测试接缝（INTERFACE §1.1 集中表）────────────────────────────────────────


class SeamsNotConfigured(RuntimeError):
    """接缝没有成组设置时导入期抛出的错误（``RuntimeError`` 子类，文案不变）。

    ``claude_cli._aux_target`` 导入本模块失败时按 provider_missing 回退，绝不绕过它直读清单。
    """


# 成组判据的触发集只取 CLAUDEBOT_CHANNELS_ROOT 与 CLAUDEBOT_PROVIDER_PATH 两个接缝：
# 设了其中之一却没把三个接缝设全 → 导入期 fail-closed。
# 只设既有的 CLAUDEBOT_CONFIG_DIR 是合法用法 → 导入放行（本模块只读，不受影响）。
_SEAM_KEYS = ("CLAUDEBOT_CONFIG_DIR", "CLAUDEBOT_CHANNELS_ROOT", "CLAUDEBOT_PROVIDER_PATH")
_NEW_SEAM_KEYS = ("CLAUDEBOT_CHANNELS_ROOT", "CLAUDEBOT_PROVIDER_PATH")
_SEAM_ERROR = "测试接缝必须成组设置"
_SEAMS_SET = frozenset(k for k in _SEAM_KEYS if os.environ.get(k))
if (_SEAMS_SET & set(_NEW_SEAM_KEYS)) and len(_SEAMS_SET) != len(_SEAM_KEYS):
    raise SeamsNotConfigured(_SEAM_ERROR)

# 清单默认指向**旧仓**那份（写入口在旧仓，本仓只读）。默认值定义在 provider_paths；
# CLAUDEBOT_PROVIDER_PATH 覆盖不变。
PROVIDERS_PATH: str = provider_paths.default_providers_path()


class ProvidersCorrupt(Exception):
    """providers.json 解析失败。"""


# ── providers.json 读 ─────────────────────────────────────────────────────

def load_providers() -> dict:
    """读 providers.json。缺失/空 → 空结构；解析失败 → ProvidersCorrupt。

    **返回值含明文 api_key**：只供 ``claude_cli._aux_target`` 取直连参数，
    不得写进日志或任何 HTTP 响应。
    """
    try:
        with open(PROVIDERS_PATH, encoding="utf-8") as f:
            raw = f.read()
    except FileNotFoundError:
        return {"providers": [], "bindings": {}}
    if not raw.strip():
        return {"providers": [], "bindings": {}}
    try:
        data = json.loads(raw)
    except ValueError as e:
        raise ProvidersCorrupt("providers.json 解析失败") from e
    if not isinstance(data, dict):
        raise ProvidersCorrupt("providers.json 解析失败")
    data.setdefault("providers", [])
    data.setdefault("bindings", {})
    if not isinstance(data["providers"], list):
        data["providers"] = []
    if not isinstance(data["bindings"], dict):
        data["bindings"] = {}
    return data


def _model_ids(entry: dict) -> list:
    """条目的模型 id 列表（对本地可手改的 JSON 容错：元素可能是 str 或 {"id":...}）。"""
    out = []
    for m in entry.get("models") or []:
        mid = m.get("id") if isinstance(m, dict) else (m if isinstance(m, str) else None)
        if isinstance(mid, str) and mid:
            out.append(mid)
    return out
