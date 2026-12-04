"""旧仓 ``providers.json`` 的只读入口（瘦身后只服务 ``claude_cli._aux_target``）。

保留：接缝成组判据（导入期 fail-closed）、清单落点 ``PROVIDERS_PATH``、``load_providers()``
与 ``_model_ids()``。旧 provider 面板的写入口、绑定、收敛器随 8765 一起下线。
"""
import json
import os

import provider_paths

# ── 测试接缝（INTERFACE §1.1 集中表）────────────────────────────────────────


class SeamsNotConfigured(RuntimeError):
    """接缝类错误的专用类型（rev8）：导入期的成组抛错与只读态的写入口抛错都用它。

    是 ``RuntimeError`` 的子类（既有用法与文案不变）；HTTP 层**只捕这一类**转 503，
    绝不 catch 宽的 RuntimeError，以免把别的 bug 吞成 503。
    """


# 成组判据的**触发集只取本轮新增的两个接缝**（rev7）：真正决定"写到哪个目录"的是
# CLAUDEBOT_CHANNELS_ROOT（写盘前缀校验基准）与 CLAUDEBOT_PROVIDER_PATH（清单落点），
# 所以设了它们之一却没设全 → 导入期 fail-closed。
# 既有的 CLAUDEBOT_CONFIG_DIR（config_loader.py:33-34，本轮之前就有）单独设是合法用法
# （本仓既有 4 处：desync/bot_stop/birthday_grade/config_loader_security）→ 导入放行，
# 但 provider_config 进**只读模式**：读入口正常、一切写入口抛同一条 SeamsNotConfigured。
# 理由：那种环境下 yml 可被重定向到真 yml 副本、bot_channel_path 仍指真目录，
# CHANNELS_ROOT 前缀校验会放过它 → "读到真 yml 却写进真目录"必须在写口挡住。
_SEAM_KEYS = ("CLAUDEBOT_CONFIG_DIR", "CLAUDEBOT_CHANNELS_ROOT", "CLAUDEBOT_PROVIDER_PATH")
_NEW_SEAM_KEYS = ("CLAUDEBOT_CHANNELS_ROOT", "CLAUDEBOT_PROVIDER_PATH")
_SEAM_ERROR = "测试接缝必须成组设置"
_SEAMS_SET = frozenset(k for k in _SEAM_KEYS if os.environ.get(k))
if (_SEAMS_SET & set(_NEW_SEAM_KEYS)) and len(_SEAMS_SET) != len(_SEAM_KEYS):
    raise SeamsNotConfigured(_SEAM_ERROR)

# 搬入本仓后的落点改变（唯一）：清单默认指向**旧仓**那份 —— 面板以后从本仓启动时，
# 写的仍是 8770 provider-proxy 与旧 bot 消费的文件。默认值定义在 provider_paths
# （与 provider_proxy 安全闸同源）；CLAUDEBOT_PROVIDER_PATH 覆盖不变。
PROVIDERS_PATH: str = provider_paths.default_providers_path()


class ProvidersCorrupt(Exception):
    """providers.json 解析失败（写操作必须拒写且不改文件）。"""



# ── providers.json 读 ─────────────────────────────────────────────────────

def load_providers() -> dict:
    """读 providers.json。缺失/空 → 空结构；解析失败 → ProvidersCorrupt。

    **返回值含明文 api_key**：仅供本模块内部与 set_bot_provider 的 provider 入参使用，
    任何 Flask 视图不得直接序列化它（HTTP 出口一律用 upsert_provider 的脱敏形状）。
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
