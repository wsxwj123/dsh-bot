# -*- coding: utf-8 -*-
"""dispatcher 交互层（INTERFACE §6.0-§6.2 / PLAN D8 / [RA] 建议3）。

门户与 bot dispatcher 之间**唯一**的出口：bot 名单、并发探活、重启命令构造与执行。
与 ``cliproxy_client`` 对称 —— 路由层不自己发请求、不自己拼平台分支。

**依赖方向只许 路由层 → 本模块**（[RA] M1）：端口出口落在这里，
``hub_routes`` / ``adapter_service`` import 它；本模块不反向 import 路由层，免得循环 import。
端口表本身已收敛到仓库根的 ``bots_registry``（扫 ``configs/*.yml``），本模块只做包装。

两个测试注入接缝（§6.0，生产零行为变化，README 不写）：
``HUB_RESTART_CMD`` 只替换"执行哪个命令串"，``HUB_BOTS_FILE`` 只替换"名单从哪来"，
其余（202 受理 / job 状态机 / 互斥 / 超时 / 脱敏 / 只留 5 条）一律不变。
两者都只在进程 env 里生效，攻击者无法经 HTTP 设置，不构成新增攻击面。
"""
import json
import os
import shlex
import signal
import subprocess
import sys
import threading
import time
import urllib.request
import uuid
from collections import OrderedDict, namedtuple
from concurrent.futures import ThreadPoolExecutor, wait
from pathlib import Path

from moments import redact

REPO_ROOT = Path(__file__).resolve().parents[1]

PROBE_TIMEOUT = 1.5       # §6.1 单次探活超时
PROBE_BUDGET = 2.0        # §6.1 整体封顶：慢 bot 不许拖住门户
PROBE_WORKERS = 8         # 并发封顶：bot 再多也不炸线程
RESTART_TIMEOUT = 180.0   # 覆盖命令路径的超时（超时后强杀进程树）
TAIL_MAX = 2000           # §6.2 tail 取尾 2000 字
JOBS_KEPT = 5             # §6.2 内存只留最近 5 条

# 门户只跟 127.0.0.1 说话，urllib 却默认吃 http_proxy —— 机器上挂着透明代理时
# 本机请求会被送出去，把在线 bot 误判成 offline（cliproxy_client 同款坑）。
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

Accepted = namedtuple("Accepted", "job_id started_at busy")
#: ``restart_plan()`` 的返回（§5b）：能不能重启 / 不能为什么 / 覆盖命令的 argv。
RestartPlan = namedtuple("RestartPlan", "available reason override")


# ---------------------------------------------------------------- 名单与端口

def _source_roots():
    """管理台读的配置根：旧系统一份 + 新系统一份（``moments/config_sources``）。

    新旧混跑期面板要同时管两边的 bot，读取面统一走这里；单个根不存在时
    读取端会跳过，不需要调用方特判。
    """
    from moments import config_sources       # 延迟 import：与 bots_registry 同一理由
    return config_sources.roots()


def _root_dirs():
    return [str(d) for _source, d in _source_roots()]


def _dsh_root():
    """新系统那套配置根，目录不存在（或那一边被 env 关掉）时回 None。

    判"这一页有没有新旧之分"用它。``roots()`` 只回答"读哪几套根"，不存在的那套
    也在里面、由读取端跳过；这里要的是"那一边到底在不在场"，所以多探一次目录。
    """
    from moments import config_sources
    for source, d in config_sources.roots():
        if source == config_sources.SOURCE_DSH:
            return Path(d) if Path(d).is_dir() else None
    return None


def bot_ports():
    """``{bot_id: port}``，**现读注册表**（唯一事实源 = ``configs/*.yml``），加 bot 零代码改动。

    原来这里是一张写死的表，加 bot 要手改一行。读不出配置目录就回空表 ——
    端口查不到 = unknown 态，比拿旧快照去连一个不相干的服务安全。
    # ponytail: 每次现读，bot 数量是个位数；真到成百上千再谈缓存。
    """
    import bots_registry      # 延迟 import：仓库根模块，别在 moments 包导入期就拉进来
    return bots_registry.ports(dirs=_root_dirs())


def _listed_configs():
    """管理台名单与来源的**唯一取数口**：两套配置根都读、含停用的，每个名字一条（同名以新
    系统那份为准）。``list_bots`` 与 ``bot_sources`` 都从这里取，所以两边永远是同一批 bot。

    新系统配置根下**文件名不是合格 bot id** 的配置不算 bot，在这里就跳过（INTERFACE §0
    第 7 条）：形状非法的，以及保留名 ``jiwen`` / ``director`` / ``voicecall``。列表、探活、
    重启全部的范围、单只重启的名单、放行闸都从这两个出口取数，改这一处就都覆盖了。
    旧系统配置根下的文件不受这条影响；``HUB_BOTS_FILE`` 注入的名单不经这里。
    """
    import config_loader          # 延迟 import：名单是请求期才要的，别拖慢模块导入
    from moments import config_sources
    return [c for c in config_loader.list_enabled_bots(include_disabled=True, dirs=_source_roots())
            if c.get("_source") != config_sources.SOURCE_DSH
            or config_sources.is_qualified_bot_id(c["_bot_id"])]


def _entry(bot_id, display_name):
    """规范化一条名单项；id 缺失/不是字符串一律抛（路由层转 500 config_unreadable）。"""
    if not isinstance(bot_id, str) or not bot_id.strip():
        raise ValueError("bot 条目缺 id")
    bot_id = bot_id.strip()
    ok = isinstance(display_name, str) and display_name.strip()
    return {"id": bot_id, "display_name": display_name.strip() if ok else bot_id}


def list_bots():
    """bot 名单 ``[{"id", "display_name"}]``。

    读不出来一律**抛异常**，由路由层统一转 ``500 config_unreadable``（§6.0 三态表第一行）——
    异常消息不出站，出站的只有类名，所以这里的文案可以写路径之外的任何提示。

    **含被停用的 bot**（``include_disabled=True``）：管理台是唯一能把它启用回来的地方，
    从列表里消失就等于停了以后再也点不回来。哪些被停了由 ``disabled_ids()`` 另外给，
    不塞进行里 —— 行的字段集是 §6.1 的契约。

    **含新旧两套配置**：混跑期面板同时管两边的 bot（来源见 ``bot_sources()``），
    同名以新系统那份为准。行的形状不变，来源不在这个出口上带。
    """
    path = os.environ.get("HUB_BOTS_FILE")
    if not path:
        return [_entry(c.get("_bot_id"), c.get("display_name")) for c in _listed_configs()]
    with open(path, encoding="utf-8") as f:
        raw = json.load(f)
    if not isinstance(raw, list):
        raise TypeError("bots 名单顶层不是数组")
    out = []
    for e in raw:
        if not isinstance(e, dict):
            raise TypeError("bots 名单元素不是对象")
        out.append(_entry(e.get("id"), e.get("display_name")))
    return out


def disabled_ids():
    """现在没在跑的 bot id 列表（排序后的）。读不出配置就回空 —— 判定不出来时按"都启用"
    显示，比让整个列表 500 好；行本身的在线状态照样如实探活。

    新旧两套配置都算，口径与投递面、后台生产者**同一处**（``bots_registry.disabled_ids``）：
    名字下只要有一份启用就算在跑（新系统那份 ``enabled: false`` 的意思是跑在旧系统，
    不是停用）。这个列表就是"哪个 bot 现在算不算在跑"在页面上的那张脸。
    """
    if os.environ.get("HUB_BOTS_FILE"):
        return []                    # 名单被注入替换（测试态）：配置目录与它无关，不猜
    try:
        import bots_registry
        return sorted(bots_registry.disabled_ids(dirs=_root_dirs()))
    except Exception:
        return []


def bot_sources():
    """``{bot_id: {"source": "legacy"|"dsh", "shadowed": bool}}``：给 /hub/api/bots 标来源用。

    - ``source``：**这个 bot 生效的那份**配置来自哪一套（在跑的那份优先，没有在跑的
      按覆盖规则取优先级最高那份）——与停用徽标、启停开关写哪份文件同一口径，
      一行里的三个东西不会各指一份文件；
    - ``shadowed``：两套里同名，**新系统那份生效**、旧那份被压住了（页面据此提示覆盖关系）。
      只有新系统那份真在生效才算"压住"：旧系统那份还在跑时，新系统那份只是停着，
      说"旧配置不再生效"就成了谎话。

    读不出来回 ``{}``（来源标注缺失不该把名单本身拖成 500）。``HUB_BOTS_FILE`` 注入名单时
    也回 ``{}``：那份名单是测试接缝，与配置目录无关，不猜来源。
    """
    if os.environ.get("HUB_BOTS_FILE"):
        return {}
    try:
        from moments import config_sources
        eff = config_sources.effective_configs()
        out = {}
        for c in _listed_configs():
            cur = eff.get(c["_bot_id"]) or c
            out[c["_bot_id"]] = {
                "source": cur.get("_source"),
                "shadowed": bool(c.get("_shadowed")) and
                            cur.get("_source") == config_sources.SOURCE_DSH,
            }
        return out
    except Exception:
        return {}


def hub_visible(entries, sources=None, strict=False):
    """``/hub/bots`` 这一页该显示的 bot：只留由**新系统**跑着的那些。

    判定不在这里发明。``bot_sources()`` 的 ``source`` 就是"这个 bot 生效的那份
    配置来自哪一套"（在跑的那份优先），本函数只按那个标记筛。旧系统在跑的那只
    不进这一页，它的开关与重启由旧面板和桌面脚本管，摆一行点不动的开关就是
    静默说谎；在新系统里停用的那只照旧留着（它生效的是新系统那份配置），
    这一页是唯一能把它点回来的地方。

    ``sources`` 传 ``bot_sources()`` 的结果（不传就现取一次，口径相同）。

    两种场合原样放行，不筛：

    - 新系统那套根不在场。单套根的机器没有新旧之分，那套根就是它自己的根，
      照旧显示全部（``HUB_CONFIGS_DSH_DIR=off`` 与目录不存在走同一条路）；
    - 来源读不出来（``bot_sources()`` 的既有 fail-open）。来源标注缺失不该把
      名单清空，宁可多显示。

    ``HUB_BOTS_FILE`` 注入名单时来源为空，同样原样放行：那份名单是测试接缝，
    与配置目录无关，不猜。

    ``strict=True`` 是**放行闸**的口径（INTERFACE §0 第 2 条），只给会起进程的两处用：
    重启全部的执行范围、单只重启的名单。上面几种兜底一律不放行，只留来源明确是
    新系统的 —— 兜底只管**显示**，不等于过闸：列出来的行点任何动作，照样按来源判。
    来源读不出、名单注入、新系统根不在场时，严格口径下结果为空。
    """
    from moments import config_sources
    src = bot_sources() if sources is None else sources
    if not strict and (not src or _dsh_root() is None):
        return list(entries)
    keep = {bot for bot, info in src.items()
            if (info or {}).get("source") == config_sources.SOURCE_DSH}
    return [e for e in entries if e["id"] in keep]


def bot_port(bot_id, cfg=None):
    """端口优先级：``DISPATCHER_PORT_<BOT大写>`` → 传入配置的 ``dispatcher_port`` → 注册表；
    都查不到回 None（unknown 态）。

    ``cfg`` 是"这个 bot 在跑的那份配置"（``config_sources.active_bot_configs`` 给的）时，
    端口取它自己写的那个。混跑期同名 bot 两套配置根里各有一份，注册表按"新系统优先"
    合并，旧栈还在跑的 bot 会查到新栈那个没在听的端口，拉起 worker 静默失败。
    不传 ``cfg`` 或那份没写端口仍走注册表，单根机器与既有调用方行为不变。

    口径与 scripts/self_initiate.py 一致，env 覆盖优先级**不变**（[I1] §6.1）。
    非法值（空串/不是数字/越界）当查不到处理，
    宁可显示 unknown 也不要拿垃圾端口去连一个不相干的服务。
    """
    raw = os.environ.get("DISPATCHER_PORT_%s" % bot_id.upper())
    if raw is None and isinstance(cfg, dict):
        raw = cfg.get("dispatcher_port")
    if raw is None:
        raw = bot_ports().get(bot_id)
    try:
        port = int(raw)
    except (TypeError, ValueError):
        return None
    return port if 0 < port < 65536 else None


# ---------------------------------------------------------------- 探活（§6.1）

def _effective_configs():
    """``{bot 名: 生效的那份配置}``（口径见 ``config_sources.effective_configs``）。

    给探活按"在跑的那份"取端口用。一个名字在两套根里各有一份时，注册表按
    "新系统优先"合并，旧栈还在跑的 bot 会查到新栈那个没人听的端口（真机实测
    bot2 旧栈 17802 在听、新栈 17952 拒连），页面上"来源 legacy、启用中、
    状态离线"三个标注互相打脸。端口与来源徽标、停用徽标必须按同一份配置算。
    接缝态（``HUB_BOTS_FILE``）与配置读不出来都回 ``{}``，这时探活退回注册表口径，不猜。
    """
    if os.environ.get("HUB_BOTS_FILE"):
        return {}
    try:
        from moments import config_sources
        return config_sources.effective_configs()
    except Exception:
        return {}


def _scalar(v, maxlen=80):
    """只让标量出站：dispatcher 将来往 /status 里塞对象也不会整包漏出去（S8）。"""
    if v is None or isinstance(v, (bool, int, float)):
        return v
    if isinstance(v, str):
        return v[:maxlen]
    return None


def _probe_one(port):
    """``POST /status``（§6.1：dispatcher 对非 POST 一律 405）。返回 dict，离线回 None。"""
    req = urllib.request.Request("http://127.0.0.1:%d/status" % port, data=b"{}",
                                 method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with _OPENER.open(req, timeout=PROBE_TIMEOUT) as r:
            body = json.loads(r.read(64 * 1024).decode("utf-8", "replace"))
    except Exception:      # 拒连/超时/非 2xx/垃圾响应 —— §6.1 表里一律 offline
        return None
    return body if isinstance(body, dict) else {}


def _settled(fut):
    """已完成且没抛异常才取值；封顶时间到还在跑的按 offline 处理。"""
    if not fut.done() or fut.cancelled() or fut.exception() is not None:
        return None
    return fut.result()


def _row(entry, port, status):
    """§6.1 的一行。offline/unknown 时后四个字段一律 null；在线也只投影这 5 个字段
    （dispatcher 还会回 session_uuid 之类，不该出站）。"""
    if port is None:
        state = "unknown"
    elif status is None:
        state = "offline"
    else:
        state = "online" if status.get("phase") == "ready" else "starting"
    row = {"id": entry["id"], "display_name": entry["display_name"], "port": port,
           "state": state, "phase": None, "pid": None,
           "queue_depth": None, "in_flight": None}
    if status is not None and port is not None:
        for k in ("phase", "pid", "queue_depth", "in_flight"):
            row[k] = _scalar(status.get(k))
    return row


def _dsh_probe(bot_id, seams=None, disabled=False):
    """dsh 行的判活（§2，实现在 ``bot_launchd.row_state``）：心跳新鲜 → online；
    否则 ``launchctl print`` 说 running → starting；否则 offline。停用的行（``disabled``）
    先问 print，它说没在跑就直接 offline。dsh 行**不发本机 HTTP 探活**。

    ``seams`` 与 ``disabled`` 都是 ``probe_bots`` 在处理请求的线程里定好的（§1a）：探活
    线程只用它们，自己不读环境、不读配置 —— 超出预算的线程会在响应之后才收尾。
    """
    from moments import bot_launchd       # 延迟 import：与 bot_launchd 双向依赖，函数内解
    state, pid = bot_launchd.row_state(bot_id, seams, disabled)
    return {"state": state, "pid": pid}


def _dsh_row(entry, port, res):
    """§2 的 dsh 行：``phase``/``queue_depth``/``in_flight`` 恒 null。

    探不下去（2 秒预算内没拿到 ``print`` 结果 / 线程异常）按第 3 档 offline ——
    拿不到 print 结论就是「没证据说它在跑」，不是 unknown。
    """
    res = res if isinstance(res, dict) else {}
    return {"id": entry["id"], "display_name": entry["display_name"], "port": port,
            "state": res.get("state") or "offline", "phase": None,
            "pid": res.get("pid"), "queue_depth": None, "in_flight": None}


def probe_bots(entries, sources=None, disabled=None):
    """并发探活，整体封顶 ``PROBE_BUDGET`` 秒（[R4D] I7：串行时 N 个离线 bot 要等 N×1.5 秒）。

    **端口取每个 bot 生效那份配置的 ``dispatcher_port``**（``_effective_configs``，
    与来源徽标、停用徽标同一份）。混跑期注册表按"新系统优先"合并，照它去探会把
    旧栈正在跑的 bot 探成离线，一行里三个标注各指一份文件。

    行数据按 ``source`` 分派（§2）：``dsh`` 行走 ``bot_launchd`` 的判活（含必要时的一次
    ``launchctl print``），与其余行走**同一个并行池**、同一个 2 秒预算 —— 不引入按行
    串行的子进程；其余行（legacy、来源为空、``HUB_BOTS_FILE`` 注入）保持既有
    ``POST /status`` 探活，行为一字不差。

    ``sources`` 传 ``bot_sources()`` 的结果（不传就现取一次，口径相同）。

    ``disabled`` 是停用的 bot id 的集合，只对 ``dsh`` 行起作用（§2 状态规则第 2 步：停用
    的行先问 launchd，它说没在跑就是离线，不凭还没过期的心跳说它在线）。列表端点把它已经
    算好的那份传进来；不传就在这里按同一个读法（``bot_launchd.enabled_of``，§0 第 8 条）
    对 dsh 行现读一次。多出来的那次 print 走的仍是下面这个并行池与 2 秒预算。

    自己吞掉全部探活异常 —— 抛出去会被路由层误判成 config_unreadable。
    """
    src = bot_sources() if sources is None else sources
    eff = _effective_configs()
    rows, dsh_t, plain_t = {}, [], []
    for e in entries:
        port = bot_port(e["id"], eff.get(e["id"]))
        if port is None:
            rows[e["id"]] = _row(e, None, None)   # unknown：没端口可打，不发探活、不占预算
        elif (src.get(e["id"]) or {}).get("source") == "dsh":
            dsh_t.append((e, port))
        else:
            plain_t.append((e, port))
    if dsh_t or plain_t:
        seams = None
        if dsh_t:
            # §1a：判活用的 launchctl 路径与新系统家目录在这里（处理请求的线程）解析一次，
            # 再交给各探活线程 —— 超预算的线程拖到响应之后，也不会回头去读环境。
            from moments import bot_launchd   # 延迟 import：理由同 _dsh_probe
            seams = bot_launchd.resolve_seams()
            if disabled is None:
                # 读配置同样只许在这里（处理请求的线程）做，探活线程拿到的是读好的结论。
                # 读不出来就按「都启用」探（与没有这一步时相同），不让它把列表拖成 500。
                try:
                    disabled = {e["id"] for e, _p in dsh_t
                                if not bot_launchd.enabled_of(e["id"])}
                except Exception:               # noqa: BLE001  探活这一层不往外抛
                    disabled = ()
        off = disabled or ()
        ex = ThreadPoolExecutor(max_workers=min(PROBE_WORKERS, len(dsh_t) + len(plain_t)))
        try:
            todo = [(e, p, True, ex.submit(_dsh_probe, e["id"], seams, e["id"] in off))
                    for e, p in dsh_t]
            todo += [(e, p, False, ex.submit(_probe_one, p)) for e, p in plain_t]
            wait([t[3] for t in todo], timeout=PROBE_BUDGET)
            for e, port, is_dsh, fut in todo:
                rows[e["id"]] = (_dsh_row if is_dsh else _row)(e, port, _settled(fut))
        finally:
            # 封顶到了就走人：join 慢线程等于没封顶（残留线程最多再挂 PROBE_TIMEOUT 秒）
            ex.shutdown(wait=False, cancel_futures=True)
    return [rows[e["id"]] for e in entries]


# ---------------------------------------------------------------- 重启（§3/§4/§4b）

def restart_plan():
    """能不能重启这一页的 bot，以及执行的计划 —— 判定的**唯一**出处（§5b）。

    返回 ``RestartPlan(available, reason, override)``：

    - ``HUB_RESTART_CMD`` 非空 → 恒可用（覆盖命令整次替换 launchd 计划），
      ``override`` 是 ``shlex.split`` 的结果；
    - 否则要求平台是 macOS 且新系统配置根在场（``config_sources.dsh_dir()`` 不是 None
      且目录存在）—— 与 ``hub_visible`` 的放行口径同源（S1）：这一页没有新系统的 bot
      就没有可重启的对象，非 macOS 上没有 launchd 可调。
    """
    raw = (os.environ.get("HUB_RESTART_CMD") or "").strip()
    if raw:
        return RestartPlan(True, None, shlex.split(raw))
    if sys.platform != "darwin":
        return RestartPlan(False, "这台机器不是 macOS，没有 launchd 可以重启 bot", None)
    if _dsh_root() is None:
        return RestartPlan(False, "新系统配置根不在场（HUB_CONFIGS_DSH_DIR 被关掉或目录"
                                  "不存在），这一页没有可管的 bot", None)
    return RestartPlan(True, None, None)


def command_runner(argv=None):
    """覆盖命令路径的 job 执行体（§3 末段）：整次重启换成执行 ``HUB_RESTART_CMD``。

    包一层既有 ``_run_command`` 保持退出码语义（``exit_code`` 如实带出）；
    子进程环境按既有口径注入新系统配置根（``_restart_env``）。
    ``argv`` 缺省现读 env；调用方传 ``restart_plan().override`` 时用的是同一份切分结果
    （单一出处，两边不会在"读哪个 env"上分叉）。

    **在处理请求的线程里调**（§1a）：命令串与子进程的环境都在这里定下，返回的闭包只拿着
    它们执行，后台不再读环境。环境 = ``_restart_env()`` 给的那份；它回空（新系统根不在场，
    照常继承）时取此刻进程环境的一份拷贝 —— 内容与原先相同，只是取的时间点提前到受理时。
    """
    if argv is None:
        argv = shlex.split(os.environ.get("HUB_RESTART_CMD") or "")
    argv = list(argv)
    env = _restart_env()
    if env is None:
        env = dict(os.environ)

    def runner():
        return _run_command(argv, RESTART_TIMEOUT, env)

    return runner


def _decode(raw):
    return (raw or b"").decode("utf-8", "replace")


def _kill_tree(proc):
    """超时后连子进程一起杀：重启脚本会 spawn 一堆孙子，只杀那层 shell 等于没杀。"""
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                           capture_output=True, timeout=10)
        else:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except Exception:
        proc.kill()


def _restart_env():
    """覆盖命令（``HUB_RESTART_CMD``）子进程的配置根：只喂新系统那套。

    覆盖命令按 ``HUB_CONFIGS_DIR`` 读注册表决定拉起谁（测试/应急接缝），而管理台
    自己那份在混跑期指着旧系统的配置根，子进程原样继承会去动旧系统的 bot（旧面板
    与桌面脚本管的那几只，不该被这一下打断）。新系统那套根不在场时回 None，
    子进程照常继承环境：单套根的机器只有它自己那一套，没什么可隔离的。
    """
    root = _dsh_root()
    if root is None:
        return None
    env = dict(os.environ)
    env["HUB_CONFIGS_DIR"] = str(root)
    return env


#: ``_run_command`` 的 ``env`` 没给时的占位。不用 None：None 交给子进程的意思是「原样继承」，
#: 「没给」与「给了但是空的」必须分得开。
_ENV_UNSET = object()


def _run_command(argv, timeout, env=_ENV_UNSET):
    """跑一次重启命令，返回 ``(state, exit_code, 合并输出)``。这里不脱敏，交调用方统一处理。

    - stdout/stderr 合并采集：脚本的报错在 stderr，只收 stdout 等于什么都看不到。
    - ``stdin=DEVNULL``：脚本万一读 stdin 会永远挂着，把互斥锁一起卡死。
    - ``start_new_session``：独立进程组，超时才有整树可杀。
    - ``env``：子进程看到的全部环境变量。``command_runner`` 在受理时算好传进来（§1a），
      给什么用什么（空表就是空环境）；没给才现算（``_restart_env()``，原来的行为）。
    """
    if not argv:
        return "failed", None, "重启命令为空"
    if env is _ENV_UNSET:
        env = _restart_env()
    try:
        proc = subprocess.Popen(argv, cwd=str(REPO_ROOT), stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                env=env,
                                start_new_session=(os.name != "nt"))
    except OSError as e:
        # 不回显命令串：它含路径与参数，属配置值（§7 末行同理）
        return "failed", None, "重启命令起不来：%s" % type(e).__name__
    try:
        out, _ = proc.communicate(timeout=timeout)
        return ("done" if proc.returncode == 0 else "failed"), proc.returncode, _decode(out)
    except subprocess.TimeoutExpired:
        _kill_tree(proc)
        try:
            out, _ = proc.communicate(timeout=10)
        except Exception:
            out = b""
        return "timeout", None, _decode(out)


class RestartJobs:
    """重启任务表 + 互斥（§6.2）。

    每个 Flask app 一份（挂 ``app.extensions``）：生产里一个进程一个 app，
    等价于 §6.2 要的"进程内互斥"；测试反复重建 app 时又互不串味。
    """

    def __init__(self, keep=JOBS_KEPT):
        self._lock = threading.Lock()
        self._jobs = OrderedDict()
        self._running = None
        self._keep = keep

    def start(self, runner, timeout=None):
        """受理一次重启（§5b）。

        ``runner`` 是**无参 callable**，返回 ``(state, exit_code, tail)``，
        ``state ∈ {done, failed, timeout}``：覆盖命令路径包一层 ``_run_command``
        （保持退出码语义），launchd 路径由 ``bot_launchd`` 提供（``exit_code`` 恒 None）。
        ``timeout`` 保留参数位：超时已由 runner 各自承担，job 层不再二次计时。

        空闲 → ``Accepted(job_id, started_at, None)``；已有任务在跑 → ``Accepted(None, None, 那个 job_id)``。
        判定与登记在同一把锁里完成，两个请求同时按下也只会放行一个。
        """
        with self._lock:
            if self._running:
                return Accepted(None, None, self._running)
            job_id = uuid.uuid4().hex[:8]
            started_at = int(time.time())
            self._jobs[job_id] = {"state": "running", "exit_code": None, "took_ms": 0,
                                  "tail": "", "started_at": started_at,
                                  "t0": time.monotonic()}
            while len(self._jobs) > self._keep:
                self._jobs.popitem(last=False)      # 只留最近 keep 条，最新的那条永远在
            self._running = job_id
        try:
            threading.Thread(target=self._run, args=(job_id, runner),
                             daemon=True, name="hub-restart").start()
        except (RuntimeError, OSError) as e:
            # BUG-27：线程起不来（进程线程数打满 / 内存不足）时互斥标记已经立起来了，
            # 而 _run 永远不会跑到那句清理 —— 之后每一次重启都恒 409 restart_in_progress，
            # 只能重启门户才能解开。这里当场收回，并把这条 job 如实标成 failed。
            self._fail_now(job_id, "重启线程起不来：%s" % type(e).__name__)
        return Accepted(job_id, started_at, None)

    def _fail_now(self, job_id, tail):
        with self._lock:
            job = self._jobs.get(job_id)
            if job is not None:
                job.update(state="failed", exit_code=None, tail=tail,
                           took_ms=int((time.monotonic() - job["t0"]) * 1000))
            if self._running == job_id:
                self._running = None

    def _run(self, job_id, runner):
        try:
            state, code, out = runner()
            # 先整段脱敏再切尾：反过来会把 token 拦腰截成正则匹配不到的碎片（§6.2）
            tail = redact.scrub_text(out)[-TAIL_MAX:]
        except Exception as e:      # 线程里漏出异常 = 互斥标记永远清不掉，后面全 409
            state, code, tail = "failed", None, type(e).__name__
        with self._lock:
            job = self._jobs.get(job_id)            # 可能已被挤出表，那就只清互斥
            if job is not None:
                job.update(state=state, exit_code=code, tail=tail,
                           took_ms=int((time.monotonic() - job["t0"]) * 1000))
            if self._running == job_id:
                self._running = None

    def get(self, job_id):
        """§6.2 的四态投影；未知 job 回 None（路由层转 404）。不回显命令串与 started_at 之外的内部字段。"""
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            took = (int((time.monotonic() - job["t0"]) * 1000)
                    if job["state"] == "running" else job["took_ms"])
            return {"state": job["state"], "exit_code": job["exit_code"],
                    "took_ms": took, "tail": job["tail"]}
