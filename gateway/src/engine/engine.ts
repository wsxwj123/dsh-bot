// 回合调度：每个聊天一条队列、一次只跑一轮；不同聊天可以并行（有上限）。
// 一轮的结局怎么处理，见方案 3.3：
//   正常结束 → 看我们自己的发送记录判断有没有回复（不看 stopReason）
//   dsh 报错但进程还活着 → 消息已经在 dsh 的历史里，不能原样重发，等一会儿后发"补救提示"，最多 N 次
//   dsh 进程死了 → 不知道消息进没进它的历史，作废这一段，换新会话、用账本补前情
//   已经有回复发出去了 → 不再重试（宁可少回一次，也不重复说话）
//   卡住 → session/cancel；取消不掉就重启 dsh，按"进程死了"处理
import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { expandHome, loadAccess, readAccess, registeredChatTarget, reloadBrain, type Access, type Brain, type BotConfig, type Route } from '../config'
import { AcpError, AcpExited, AcpTimeout, type SessionUpdate } from '../dsh/acp'
import { buildDshEnv, defaultDshCommand, type DshProcess, type DshSpec } from '../dsh/process'
import { buildPatchRows, modelValue, patchText, promptFingerprint, restartFingerprint, skillsDigest, type PatchInput } from '../dsh/profile'
import type { InboundRow, Ledger, RecoveryReport, SegmentRow, TurnKind } from '../ledger'
import { maskChatId, safeError, type Logger } from '../log'
import type { McpServer, ToolDef } from '../mcp/server'
import { linkStaleAfterMs, type TelegramApi } from '../telegram/api'
import { isGroupChat, parseCommand } from '../telegram/inbound'
import { readSeenGroups } from '../telegram/groups_seen'
import { dedupGroupKey, dedupTranscriptLines } from '../group/transcript'
import type { GroupTranscript, TranscriptLine } from '../group/transcript'
import { describeResults, normText, planParts, type Sender } from '../telegram/sender'
import { Backoff, randomToken, sleep } from '../util'
import { MemoryStore } from '../memory'
import { imageBlock, MAX_SHARED_IMAGE_BYTES, Media, readSharedImage, rowMedia } from '../media/media'
import { consumeSharedImages, GROUP_IMAGE_SCAN_LIMIT, GROUP_IMAGE_WINDOW_MS, MAX_GROUP_IMAGES_PER_TURN, parseWatermark, watermarkJson } from '../group/shared_images'
import { Commitments } from '../commit/service'
import { situLine, SituationBridge } from '../life/situation'
import { createHangRuntime, takeHangArchive, type HangRuntime } from '../life/hang_runtime'
import { MAX_ONGOING_EVENTS, ongoingLine, queryOngoingEvents } from '../life/ongoing'
import { LifeActions } from '../life/actions'
import { effectiveEngine, ImageSwitch } from '../life/image_switch'
import { effectiveVoiceModel } from '../life/voice_model'
import { loadFeatures, readFeatures, type Features } from '../features'
import { StickerService } from '../stickers/sticker'
import {
  buildGroupRecapBlocks, buildRecapText,
  cleanSummary, formatHeldContext, formatLedgerSummaryPrompt, formatMemoryHint, formatMessages, formatSeedParts,
  DM_RECAP_LIMIT, DM_RECAP_WINDOW_MS, GROUP_RECAP_LIMIT, GROUP_RECAP_WINDOW_MS,
  MAX_RECAP_IMAGE_BYTES, MAX_RECAP_IMAGE_SIDE, RECAP_IMAGE_PLACEHOLDER,
  NEW_SEGMENT_HINT, NUDGE_NO_ACTION, NUDGE_RETRY, selectRecapRows, summaryPrompt,
  type GroupRecapRow,
} from './format'
import { compactReply, formatModelList, formatProviders, HELP_TEXT, parseModelChoices, providersOf, resolveModel, splitReply, summaryReply, type KeyStatus, type ModelChoice, type ProviderView } from './commands'
import { ImagesUnsupportedTracker } from './image_support'
import { HeldNotices, OutageResend } from './outage'
import { mergeRoutes, normName, readProviders, ProvidersUnreadable, DEFAULT_CONTEXT, type ProvidersSnapshot, type MergedProviders, type ProviderEntry, type ProviderApi } from '../providers/store'

/**
 * 被晾追问等多久的倍数：按关系数值（好感 + 信任）调，越亲近追得越快（用户在 M3 真机验收后定的）。
 * 很亲近（两项都 100）0.5 倍，一般（两项都 50）1 倍，生疏（两项都 0）1.5 倍。读不到关系数值就按 1 倍。
 */
export function hangPace(channelDir: string): number {
  try {
    const r = JSON.parse(readFileSync(join(channelDir, 'relationship.json'), 'utf8'))
    const a = Number(r?.affection)
    const t = Number(r?.trust)
    if (!Number.isFinite(a) || !Number.isFinite(t)) return 1
    const close = Math.max(0, Math.min(1, (a + t) / 200))
    return 1.5 - close
  } catch { return 1 }
}

function safeMeta(m: string | null): Record<string, unknown> | null {
  try { return m ? JSON.parse(m) as Record<string, unknown> : null } catch { return null }
}

/** 旧调度器的被晾提示以 [hang-check] 开头；新系统统一用 ⟦系统…⟧ 标记程序说明 */
function hangText(t: string): string {
  return t.replace(/^\[hang-check\]\s*/, '⟦系统·被晾⟧ ')
}

/** 发给模型的一块内容：文字、一张图片（文件路径由引擎自己读），或已经读好的图片字节（群记录里的图） */
type Block = string | { image: string } | { imageData: string; mimeType: string }

/** 两阶段水位：计划阶段只算好键值，等内容 prompt 首次成功后才落盘 */
type PendingMeta = { key: string; value: string }

/** 私聊回合的群近况计划：文本/图片交错，图片紧跟对应行 */
type GroupRecapPlan = {
  blocks: Block[]
  /** picked 中**成功读出**、以及 document/超上限这类「换通道也不该再试」的行的键；
 *  **读失败**的行不认领——留给 groupImages 按它自己的 8 MiB 老规则重试一次。群图通道据此跳过。 */
  handledKeys: ReadonlySet<string>
  /** 本回合已读出的 realpath，群图通道据此不再重复读 */
  seenReals: ReadonlySet<string>
  pendingMeta: PendingMeta
}

function promptItems(blocks: Block[], noImages: boolean): object[] {
  return blocks.map(b => {
    if (typeof b === 'string') return { type: 'text', text: b }
    const img = noImages ? null : 'image' in b ? imageBlock(b.image) : { type: 'image', mimeType: b.mimeType, data: b.imageData }
    return img ?? { type: 'text', text: '⟦对方发来一张图片（内容对你不可见；对方问起时如实说，没问就别主动提）⟧' }
  })
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

/** 主人能用的命令（/start 等其它命令照样被网关吞掉，不交给模型） */
export const OWNER_COMMANDS = new Set(['clear', 'compact', 'summary', 'model', 'models', 'provider', 'providers', 'help', 'commands'])

/** 预算小的时候，新段开头的原话最多占预算的这个比例（按一个字一个 token 算，宁可少带） */
const SEED_RECENT_RATIO = 0.1
/** 电话记录（state='held'）收下后多久没有一轮就作废（INTERFACE-voicecall-dsh ③.3「过期」） */
const HELD_TTL_MS = 72 * 3600_000
/** 一轮最多带几条电话记录，更早的标 dropped */
const HELD_MAX = 5
/** 停网关的总时限：等进行中的轮 + 收尾 + 停 dsh 都要在 launchd 的 20 秒强杀之前做完（plist 没写 ExitTimeOut） */
const STOP_BUDGET_MS = 18_000
/** 给停止收尾和关账本留的余量 */
const STOP_SETTLE_RESERVE_MS = 1_000
/** 停 dsh 每一段等待（关输入后、SIGTERM 后）的上下限：上限即 DshProcess.stop 的缺省值 */
const DSH_STOP_GRACE_MS = 5_000
const STOP_DSH_MIN_GRACE_MS = 200
/** 网关正在停止：ensureDsh 不再拉起 dsh。调用方按"停用"结束，不算启动失败、不进退避 */
class EngineStopping extends Error { constructor() { super('gateway stopping, dsh not started') } }

type ActiveTurn = {
  turnId: number
  rootId: number
  chatId: string
  segmentId: number
  sessionId: string
  startedAt: number
  lastProgressAt: number
  toolsInFlight: number
  replyCalls: number
  delivered: number
  silent: boolean
  cancelledAt: number | null
  /** summary：换段时写摘要的一轮，所有工具都锁住 */
  mode: 'chat' | 'summary'
  /** 模型直接输出的文字（写摘要那一轮要用） */
  textOut: string
}

type ChatState = { running: boolean; timer: ReturnType<typeof setTimeout> | null; active: ActiveTurn | null }

type Outcome = (
  | { type: 'ok'; stopReason: string }
  | { type: 'cancelled' }
  | { type: 'error'; err: string; kind: TurnErrorKind }
  | { type: 'crashed'; err: string }
) & { used?: number | null; text?: string }

const LOCKED = { text: '现在是整理记忆的时间，不能调用工具，也不会发给对方。请直接输出摘要正文。', isError: true }

/**
 * 认空内容的那两句话、交给 dsh 的重试策略写法，都只在这一版 dsh 上核对过（harness/package.json 钉的就是它）。
 * 升级 dsh 时先重跑 lab/dsh/offline/b23-*.ts，结果一致再改这里。
 */
const VERIFIED_DSH_VERSION = '0.2.0-rc.2'

/** 启动时要不要提醒"dsh 的版本没验证过"：要提醒就返回那个版本号。用了自定义启动命令（跑的不是 harness 目录里那一份）、或读不到版本号时不检查 */
export function unverifiedDshVersion(installed: string, customCommand: boolean): string | null {
  const version = installed.slice(0, 40)
  return customCommand || !version || version === VERIFIED_DSH_VERSION ? null : version
}

export function brainKey(b: Brain): string {
  return `${b.provider}/${b.model}/${b.reasoningEffort ?? ''}`
}

/** 覆盖记录认的配置键：brainKey 再带上管理台选定的时刻（适配服务 13.7）。没有 chosenAt 时与 brainKey 相同，已存的覆盖照旧有效 */
export function overrideKey(b: Brain): string {
  return b.chosenAt ? `${brainKey(b)}#${b.chosenAt}` : brainKey(b)
}

/** 供应商身份：名字；自建的再加 @<epoch>（身份变了就换段，方案 3.2 第 6 条）。身份里不含 / */
export function identityOf(key: string): string {
  const i = key.indexOf('/')
  return i < 0 ? key : key.slice(0, i)
}

/** 换段/超长重试要用的重试原因 */
type RollReason = 'provider-changed' | 'context-overflow' | 'thinking-history'

/** 一轮报错归成哪一类。other 是普通失败，走补救 */
export type TurnErrorKind = 'empty-response' | 'fatal' | 'context-overflow' | 'thinking-history' | 'other'

/**
 * 报错归类的规则表：有先后，先命中先算。dsh 或上游多了新句子只改这张表。匹配的是已经去掉模型名的文字（见 classifyTurnError）。
 * - empty-response：dsh 把"正常结束但没有任何内容"报成这两句（0.2.0-rc.2 实测）。前一句是自建与配置文件路由（三种接口格式同一句），
 *   后一句是内置 deepseek-official。ACP 的报错和通知里都没有错误码，只能认句子。必须是第一个 `turn failed: ` 之后一直到句尾整句相等，
 *   前后多一截都不算（`turn failed: 502: upstream returned no content` 是上游的话，不是它）。
 * - fatal：模型那边拒绝了请求（密钥、余额、模型名），重试没用。
 * - context-overflow / thinking-history：上游因上下文超长、历史思考被拒而拒绝（方案 3.2 第 10、11 条；只看文字，不以状态码为条件）。
 */
const TURN_ERROR_RULES: [Exclude<TurnErrorKind, 'other'>, RegExp][] = [
  ['empty-response', /^(?:(?!turn failed: ).)*turn failed: (?:model "" returned a completed response with no content|DeepSeek Messages returned no content)$/s],
  ['fatal', /MISSING_CREDENTIAL|INVALID_CREDENTIAL|QUOTA|UNKNOWN_MODEL|unauthori[sz]ed|authentication|invalid api key|insufficient|balance|\b40[123]\b/i],
  ['context-overflow', /context length|context_length|maximum context|prompt is too long|too many tokens|context_window/i],
  ['thinking-history', /reasoning_content|thinking/i],
]

/**
 * 从一轮的报错文字认出它是哪一类。紧跟在 `model `、`provider ` 后面那对引号里的名字先去掉，不参与匹配：
 * 模型名叫 x-thinking-401-quota 时，报错不会因为名字被当成"历史思考被拒"或"上游拒绝"。
 * 只去这两处，不去所有引号内容：上游的报错常是一段 JSON，关键词都在引号里。
 */
export function classifyTurnError(text: string): TurnErrorKind {
  const t = text.replace(/(model|provider) "[^"]*"/g, '$1 ""')
  return TURN_ERROR_RULES.find(([, re]) => re.test(t))?.[0] ?? 'other'
}

export class Engine {
  private chats = new Map<string, ChatState>()
  private runningCount = 0
  private waiting = new Set<string>()
  private loaded = new Map<string, number>() // sessionId → dsh 代数
  private dshStarting: Promise<void> | null = null
  /** 空闲重启 dsh 进行中：这期间来的消息要等旧进程停完再用新进程（CI 上抓到过：消息被交给正在退出的旧进程） */
  private restarting: Promise<void> | null = null
  /** 开轮前为路由补的重启（restartForRouteIfNeeded）：同时要重启的轮共享这一次，不各重启一次 */
  private routeRestart: Promise<void> | null = null
  /** 正在 restartForRouteIfNeeded 里等这次重启的轮数（它们还没开轮，重启前的等待不该等它们） */
  private routeWaiters = 0
  /** 启动时清理旧 dsh 的任务；拉起新 dsh 之前必须等它做完，免得把新进程当成旧的清掉 */
  private reaping: Promise<void> = Promise.resolve()
  private dshBackoff = new Backoff(2_000, 60_000)
  private dshNextTryAt = 0
  private dshFailures = 0
  private fingerprint = ''
  /** 配置文件里的模型；this.brain 是实际在用的（可能被 /model 换过） */
  private configBrain: Brain
  /** 本 bot 配置文件里的路由（不含自建），用来区分"配置文件里的"与"自建的" */
  private fileRoutes: Record<string, Route>
  /** 最近一次读到的 <根>/providers.json（读坏时为上一次的好值；从没读到过为 null） */
  private sharedProviders: ProvidersSnapshot | null = null
  /** 最近一次读 providers.json 成功没有（读坏 = false，覆盖只暂停、不清） */
  private providersReadable = true
  /** providers.json 的 mtime+inode+大小指纹，用来发现改名替换 */
  private providersSig = ''
  private providerMerge: MergedProviders | null = null
  /** 注入：处理 `/provider refresh`（ProviderCommands）；注入：每次轮询调用（ProviderService 处理到点删键） */
  providerCommand?: (name: string, args: string, chatId: string) => Promise<string>
  onPoll?: () => void
  /** 这个聊天上一轮是不是以出错结束（跨供应商换段时不碰旧会话） */
  private lastTurnErrored = new Set<string>()
  /** dsh 汇报的思考档位缓存：<供应商>/<模型> → 档位（dsh 重启清空） */
  private effortCache = new Map<string, string[]>()
  /** dsh 回报的可选模型（最近一次看到的） */
  private modelChoices: ModelChoice[] = []
  /** 正在跑的 dsh 用的系统提示词的指纹（dsh 启动时算） */
  private promptKey = ''
  private restartPending = false
  private stopping = false
  /** 停止时等到点仍有轮没结束：这些轮交给停止收尾（settleOnStop），回合代码此后不再写它们的结束结果 */
  private handedToStopSettle = false
  /** 停止期间有回复段被 sender.halt 拦下的回合串（root_id）：一段都没送达时入站放回队列、段作废（runBatch 里用） */
  private readonly replyHaltedRoots = new Set<number>()
  private noticeAt = new Map<string, number>()
  /** 线路不通时攒着的主人通知（outage-delivery）：只在内存，断线期间重启就丢 */
  private readonly heldNotices = new HeldNotices(20)
  /** 恢复后（或启动后）那一次补发检查的定时器：又翻转一次就重新计时 */
  private resendTimer: ReturnType<typeof setTimeout> | null = null
  /** 最近一次断网的起止（补发提示里写）；网关重启后不知道，为 null */
  private lastOutage: { from: number; to: number | null } | null = null
  readonly outage: OutageResend
  private timers: ReturnType<typeof setInterval>[] = []
  private configMtime = 0
  private personaMtime = 0
  /** access.json 与技能文件的签名（watchKey，补充文件 11.4、11.5）；变了才重算重启指纹 */
  private watchedKey = ''
  private lastProbeOkAt = 0
  private probeFailures = 0
  private unhealthySince: number | null = null
  brain: Brain
  botUsername = ''
  /** 启动时 getMe 问到的：隐私模式关了没有（看得到群里全部消息）、BotFather 里是否允许进群；还没问到为 null */
  botCaps: { canReadAll: boolean | null; canJoinGroups: boolean | null } = { canReadAll: null, canJoinGroups: null }
  /** 群聊记录（main 里设置）：私聊时取"群里近况" */
  groups: GroupTranscript | null = null
  /** 群记录里允许读的图片目录（main 启动时收集并冻结）；空 = 不读 */
  sharedReadDirs: readonly string[] = []
  /** 拿不到自己的用户名时 self 检查不可用，每个群只提醒一次 */
  private selfCheckNoted = new Set<string>()
  readonly memory: MemoryStore
  readonly situation: SituationBridge
  readonly commitments: Commitments
  readonly hang: HangRuntime
  readonly media: Media
  readonly actions: LifeActions
  readonly stickers: StickerService
  /** 模型「看不见图」的判定与禁用状态（连续失败计数、30 分钟过期、换模型清空） */
  private readonly imageSupport: ImagesUnsupportedTracker
  /** 功能开关（约定 v1.1 5.19）：启动时读，配置文件变了重读；工具与运行规则跟着它，等空闲换新会话生效 */
  features: Features

  constructor(
    readonly cfg: BotConfig,
    readonly ledger: Ledger,
    readonly log: Logger,
    readonly api: TelegramApi,
    readonly sender: Sender,
    readonly dsh: DshProcess,
    readonly mcp: McpServer,
  ) {
    this.features = this.readFeatures()
    this.imageSupport = new ImagesUnsupportedTracker({ logger: log })
    this.fileRoutes = cfg.brain.routes
    this.providerMerge = mergeRoutes(this.fileRoutes, null)
    this.configBrain = { ...cfg.brain, routes: this.providerMerge.routes }
    this.checkProviders(true) // 启动就读一次 <根>/providers.json（读坏当空，方案 3.2 第 2 条）
    this.brain = this.withOverride(this.configBrain)
    this.memory = new MemoryStore(cfg.memoryDir)
    this.media = new Media({
      api, ledger, log, mediaDir: cfg.mediaDir, bridgeUrl: cfg.gw.voiceBridgeUrl,
      bridgeToken: () => this.credRef('VOICE_BRIDGE_TOKEN'),
      sharedDirs: () => this.cfg.gw.imageDirs.map(expandHome),
    })
    this.actions = new LifeActions({
      botId: cfg.lifeId, imageAgent: cfg.id, configPath: cfg.configPath, log, mediaDir: cfg.mediaDir,
      imageProvider: () => this.imageEngine(),
      imageSkillDir: e => {
        const configured = e === 'comfyui' ? this.cfg.gw.comfyuiSkillDir : this.cfg.gw.imageSkillDir
        if (configured) return configured
        // 本机共享技能目录优先：镜像站的 endpoint/令牌写在它的 .env.local 里，
        // 仓内副本是给公开版分发的、不含这份配置。2026-10-27：新建的 bot 不配
        // image_skill_dir 时落到仓内副本，于是「镜像站 token 打官方站」→ 认证失败。
        const shared = join(homedir(), '.claude', 'skills', `${e}-skill`)
        return existsSync(shared) ? shared : join(import.meta.dir, '..', '..', '..', 'skills', `${e}-skill`)
      },
      globalCfg: () => this.cfg.gw.globalCfg,
      stateDb: () => this.cfg.gw.botlifeDb,
      credRef: name => this.credRef(name),
      notify: (chatId, text, key) => { this.injectSynthetic(chatId, text, key, { source: 'image' }) },
      syncWaitMs: () => this.cfg.gw.imageWaitMs,
    })
    this.situation = new SituationBridge(cfg.id, cfg.configPath, log, cfg.gw.situationCmd, cfg.gw.situationTtlMs)
    this.stickers = new StickerService({ api, ledger, log })
    this.commitments = new Commitments({
      ledger, log, situation: this.situation,
      lifeOn: () => this.features.life,
      timeZone: () => this.cfg.gw.timezone,
      inject: (chatId, text, key, meta) => this.injectSynthetic(chatId, text, key, meta),
      isBusy: chatId => this.chat(chatId).running,
      notifyOwner: (key, text) => void this.notifyOwner(key, text),
      retryMs: cfg.gw.commitRetryMs,
      linkDown: () => api.link.state === 'down',
    })
    this.outage = new OutageResend({
      ledger, log,
      timeZone: () => this.cfg.gw.timezone,
      schedule: chatId => this.schedule(chatId),
      notifyOwner: (key, text) => void this.notifyOwner(key, text),
    })
    // 被晾追问（从旧调度器原样搬来）：状态文件放在 state 目录；追问写成账本里的合成消息
    this.hang = createHangRuntime({
      channelDir: cfg.stateDir,
      inject: (chatId, text) => { this.injectSynthetic(chatId, hangText(text), `hang:${chatId}:${Date.now()}`, { source: 'hang' }) },
      probe: () => this.situation.current(),
      log: line => this.log.info('hang', { detail: line }),
      pace: () => hangPace(this.cfg.channelDir),
    })
    this.dsh.onUnexpectedExit = () => { this.loaded.clear() }
  }

  // ─── 工具（挂给模型的 MCP 工具） ───

  static tools(engine: () => Engine): ToolDef[] {
    return [
      {
        name: 'reply',
        description: '给对方发消息。这是对方能看到你说话的唯一方式。text 里用空行分段，会按段依次发出。返回每段是否送达。默认发在当前聊天；要发到别的聊天（比如被要求去某个群说话）就传 chat_id，不知道编号时先调用 list_chats。',
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '要发的文字' },
            chat_id: { type: 'string', description: '可选：发到哪个聊天（字符串形式的数字编号，群号是负数）。不传就发在当前聊天。不能发到没登记过的聊天；不知道编号时先调用 list_chats' },
            reply_to: { type: 'number', description: '可选：要引用回复的消息编号（⟦…⟧ 里 # 后面的数字）' },
            files: { type: 'array', items: { type: 'string' }, description: '可选：要一起发的图片或文件的绝对路径' },
            as_voice: { type: 'boolean', description: '可选：同时发语音。每段先发文字，再发这一段的语音' },
            voice_text: { type: 'string', description: '可选：语音朗读稿（as_voice 时用）。用空行分段，和 text 的段一一对应；不写就读 text 本身' },
            voice_emotion: { type: 'string', description: '可选：语音的情绪，比如 HAPPY、SAD、ANGRY、NEUTRAL' },
            voice_instruct: { type: 'string', description: '可选：语气提示，十个字以内，比如"小声""撒娇"' },
          },
          required: ['text'],
        },
        call: (args, ctx) => engine().toolReply(args, ctx),
      },
      {
        name: 'list_chats',
        description: '看看自己能发到哪些聊天：当前聊天的编号、登记过的群和私聊。只读，不会发任何消息。要往别的聊天发消息但不知道 chat_id 时先调这个。',
        inputSchema: { type: 'object', properties: {} },
        call: (_args, ctx) => engine().toolChats(ctx),
      },
      {
        name: 'react',
        description: '给某条消息加一个表情回应（例如 ❤️、👍、😂）。',
        inputSchema: {
          type: 'object',
          properties: { message_id: { type: 'number', description: '消息编号' }, emoji: { type: 'string', description: '一个表情' } },
          required: ['message_id', 'emoji'],
        },
        call: (args, ctx) => engine().toolReact(args, ctx),
      },
      {
        name: 'sticker',
        description: '发表情包（GIF/贴纸）。list：看库里有什么（可按英文标签或中文分类搜，只回标签和 id）；send：把一条发到当前聊天（按 id 或标签）。库分 sfw / nsfw 两档；什么时候发、发哪一档按人设里的表情包规则来。',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'send'], description: 'list 看有什么；send 发一条' },
            query: { type: 'string', description: 'list：关键词（英文标签或中文分类，不填列出全部）；send：要找的标签，可以只写一部分' },
            id: { type: 'string', description: 'send：sticker id（list 结果里 #sfw:12 这种）' },
            tier: { type: 'string', enum: ['sfw', 'nsfw'], description: '可选：只看 / 只发这一档' },
          },
          required: ['action'],
        },
        call: (args, ctx) => engine().toolSticker(args, ctx),
      },
      {
        name: 'remember',
        description: '把值得长期记住的事记下来（对方的喜好、重要的日子、你们的约定、你们之间发生的事）。一次一条，写清楚是什么。不要记密码、证件号这类敏感信息。',
        inputSchema: { type: 'object', properties: { text: { type: 'string', description: '要记住的一件事，一两句话' } }, required: ['text'] },
        call: (args, ctx) => engine().toolRemember(args, ctx),
      },
      {
        name: 'image_guide',
        description: '生图的写法说明（第一次生图前看一遍；同一段对话里看过就不用再看）。',
        inputSchema: { type: 'object', properties: {} },
        call: (args, ctx) => engine().toolLife('guide', args, ctx),
      },
      {
        name: 'generate_image',
        description: '生成图片（自拍、给对方看的照片、朋友圈配图）。按 image_guide 的规则写好描述再调用。一轮要几张（2 张、3 张或更多）就先把每张描述写好、一次传 images（不要拆成几次调用）；同一动作换视角的几个机位再加 same_seed: true，几张共用一个种子、场景一致；NovelAI 由网关逐张生成。返回图片路径（多张时全部返回）；生成得慢时先返回"还在生成"，好了程序会告诉你。',
        inputSchema: {
          type: 'object',
          properties: {
            intermediate: { type: 'object', description: 'NovelAI：单张时用，按 image_guide 写好的结构化描述（intermediate.json 的内容）' },
            prompt: { type: 'string', description: 'ComfyUI：单张时用，英文描述' },
            ratio: { type: 'string', enum: ['portrait', 'landscape', 'square', 'wide'], description: '画幅' },
            reuse_seed: { type: 'boolean', description: '续上一轮已经发过的图才用：为 true 沿用上一张的 seed。只能和单张配合，不能和 images 一起用' },
            same_seed: { type: 'boolean', description: '和 images 一起用：这几张是同一动作的不同机位时设 true，网关让它们共用同一个种子（场景一致、只换机位）；各张构图互不相关时不设' },
            images: {
              type: 'array',
              description: '这一轮要出的所有图（2 张、3 张或更多，一次写全）。每项给 intermediate（NovelAI）或 prompt（ComfyUI），可带 ratio。NovelAI 逐张生成、ComfyUI 最多 4 张同时，全部跑完一次性返回路径；某张失败不影响其余。同一动作的几个机位加 same_seed: true。不要和 reuse_seed 一起用',
              items: {
                type: 'object',
                properties: {
                  intermediate: { type: 'object', description: 'NovelAI：这一张的结构化描述' },
                  prompt: { type: 'string', description: 'ComfyUI：这一张的英文描述' },
                  ratio: { type: 'string', enum: ['portrait', 'landscape', 'square', 'wide'], description: '这一张的画幅' },
                },
              },
            },
          },
        },
        call: (args, ctx) => engine().toolLife('image', args, ctx),
      },
      {
        name: 'moments',
        description: '朋友圈：recent 看最近的圈（whose：self=你自己发的、user=主人/对方发的、或别的 bot 的 id；对方说"你的朋友圈/我朋友圈"时注意别传反——问他自己发的用 user，问你自己发的才用 self。days 默认 7；7 天查不到时把 days 放宽到 30 再查一次，别直接说"你没发过"）；like 点赞或取消（moment_id）；reply 评论或回复评论（moment_id、parent_comment_id（评论圈本身填 0）、text、可选 image）；post 发一条圈（可选 topic、visibility=public/private）；set_image 给圈配图（moment_id、images）；delete_comment 删自己的评论（comment_id）。',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['recent', 'like', 'reply', 'post', 'set_image', 'delete_comment'] },
            whose: { type: 'string' }, days: { type: 'number' }, moment_id: { type: 'number' }, parent_comment_id: { type: 'number' },
            comment_id: { type: 'number' }, text: { type: 'string' }, image: { type: 'string' }, topic: { type: 'string' },
            visibility: { type: 'string', enum: ['public', 'private'] }, images: { type: 'array', items: { type: 'string' } },
          },
          required: ['action'],
        },
        call: (args, ctx) => engine().toolLife('moments', args, ctx),
      },
      {
        name: 'commitment_create',
        description: '登记一件答应对方将来要做的事（比如"三点提醒你""明早叫你起床""周五陪你看电影"）。到点时程序会提醒你去做。每天都要做的事（比如每天早上叫对方起床）repeat 写 daily，when 写几点。',
        inputSchema: {
          type: 'object',
          properties: {
            content: { type: 'string', description: '要做的事，一句话' },
            when: { type: 'string', description: '什么时候：可以写"今晚八点""明天早上""30分钟后""起床后""下班后""周五晚上"，或 2026-10-07T09:00' },
            quote: { type: 'string', description: '你当时对对方说的原话（可选）' },
            repeat: { type: 'string', enum: ['daily'], description: '每天都要做的事写 daily（when 写一天里的几点，比如"早上七点"、07:30）；一次性的不填' },
          },
          required: ['content', 'when'],
        },
        call: (args, ctx) => engine().toolCommit('create', args, ctx),
      },
      {
        name: 'commitment_list',
        description: '查看这个聊天里还没兑现的承诺。',
        inputSchema: { type: 'object', properties: {} },
        call: (args, ctx) => engine().toolCommit('list', args, ctx),
      },
      {
        name: 'commitment_cancel',
        description: '取消一件承诺（不打算做了、对方说不用了、登记错了）。每天重复的会整个取消，以后都不再提醒。',
        inputSchema: { type: 'object', properties: { id: { type: 'number', description: '承诺编号' }, reason: { type: 'string' } }, required: ['id'] },
        call: (args, ctx) => engine().toolCommit('cancel', args, ctx),
      },
      {
        name: 'commitment_done',
        description: '把一件承诺标成已经做到（提前做到了、刚做完）。每天重复的只算今天这一次，明天到点照常提醒。',
        inputSchema: { type: 'object', properties: { id: { type: 'number', description: '承诺编号' }, note: { type: 'string', description: '怎么做到的，一句话（可选）' } }, required: ['id'] },
        call: (args, ctx) => engine().toolCommit('done', args, ctx),
      },
      {
        name: 'stay_silent',
        description: '这一轮决定不回复对方时调用，写明原因（原因不会发给对方）。',
        inputSchema: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
        call: (args, ctx) => engine().toolSilent(args, ctx),
      },
    ]
  }

  private activeFor(chatId: string, segmentId: number): ActiveTurn | null {
    const at = this.chats.get(chatId)?.active
    return at && at.segmentId === segmentId ? at : null
  }

  async toolReply(args: Record<string, unknown>, ctx: { chatId: string; segmentId: number }) {
    const at = this.activeFor(ctx.chatId, ctx.segmentId)
    if (!at) return { text: '这一轮已经结束，消息没有发出。', isError: true }
    if (at.mode === 'summary') return LOCKED
    const text = typeof args.text === 'string' ? args.text : ''
    const files = Array.isArray(args.files) ? args.files.filter((f): f is string => typeof f === 'string') : []
    if (!text.trim() && files.length === 0) return { text: 'text 不能为空。', isError: true }
    // 跨聊天：chat_id 来自模型输出，属于不可信输入（提示词注入可控）。
    // 类型、格式、登记表、群开关任一不过都直接拒绝，且零副作用（不发送、不写账本、不写群记录、不动轮次计数）。
    const rawChat = args.chat_id
    let target = at.chatId
    let cross = false
    if (rawChat !== undefined && rawChat !== null) {
      if (typeof rawChat !== 'string') {
        this.log.warn('tool.reply_target_rejected', { turn: at.turnId, reason: 'type', kind: typeof rawChat })
        return { text: '没有发出：chat_id 必须是字符串（数字也要写成带引号的字符串）。不要告诉对方已经发了。[E_TYPE]', isError: true }
      }
      const c = rawChat.trim()
      if (c && c !== at.chatId) {
        const kind = c.startsWith('-') ? 'group' : 'dm'
        if (!/^-?[1-9]\d{0,19}$/.test(c)) {
          this.log.warn('tool.reply_target_rejected', { turn: at.turnId, reason: 'format', kind })
          return { text: '没有发出：chat_id 只能是不带前导 0 的十进制数字（最多 20 位），群号是负数。不要告诉对方已经发了。[E_FORMAT]', isError: true }
        }
        const access = readAccess(this.cfg.channelDir)
        if (!access) {
          this.log.warn('tool.reply_target_rejected', { turn: at.turnId, reason: 'config', kind, dst: maskChatId(c) })
          return { text: '没有发出：聊天登记表读不出来，暂时不能发到别的聊天（发到当前聊天不受影响）。不要告诉对方已经发了。[E_CONFIG]', isError: true }
        }
        const reg = registeredChatTarget(access, c)
        if (!reg) {
          this.log.warn('tool.reply_target_rejected', { turn: at.turnId, reason: 'not_registered', kind, dst: maskChatId(c) })
          return { text: `没有发出：${maskChatId(c)} 不在登记过的聊天里，不能发过去。不要告诉对方已经发了。[E_NOT_REGISTERED]`, isError: true }
        }
        if (reg.kind === 'group' && !this.features.groups) {
          this.log.warn('tool.reply_target_rejected', { turn: at.turnId, reason: 'groups_off', kind, dst: maskChatId(c) })
          return { text: '没有发出：群聊功能现在关着，不能发到群。不要告诉对方已经发了。[E_GROUPS_OFF]', isError: true }
        }
        target = reg.chatId
        cross = true
      }
    }
    const replyToRaw = Number(args.reply_to)
    const wantedReplyTo = Number.isInteger(replyToRaw) && replyToRaw > 0
    // 跨聊天时 reply_to 没有意义（消息编号只属于当前聊天），忽略并在成功文案里说明
    const replyTo = cross ? undefined : (wantedReplyTo ? replyToRaw : undefined)
    // 模型偶尔会在同一轮里把刚说过的话再发一遍（真机验收里见过）。这里拦住：
    // 大半段落和这一轮已发出的相同，就整次不发；只有个别段相同，就只跳过那几段。
    // 去重按目标聊天隔离：同一轮先往 A 发「好」再往 B 发「好」，两次都要发出
    const already = new Set(this.ledger.sentTextsInChain(at.rootId, cross ? target : undefined).map(normText))
    if (already.size > 0 && files.length === 0) {
      const texts = planParts(text, [], this.access()).flatMap(i => (i.kind === 'text' ? [normText(i.text)] : []))
      const dup = texts.filter(t => already.has(t)).length
      if (texts.length > 0 && dup * 2 >= texts.length) {
        this.log.warn('tool.reply_duplicate_blocked', { turn: at.turnId, parts: texts.length, duplicates: dup })
        return { text: '这些话这一轮已经发给对方了，对方都看到了，这次没有重复发送。这一轮可以结束了。' }
      }
    }
    at.toolsInFlight++
    at.replyCalls++
    at.lastProgressAt = Date.now()
    // 发语音关着（约定 v1.1 5.19）：as_voice 不生效，只发文字
    const asVoice = this.features.voice && (args.as_voice === true || args.as_voice === 'true')
    // access.json 每次发语音现读（改了不用重启）：音色，和约定 v0.8 B.3 的合成模型（没设就不带）
    const voiceAccess = asVoice ? this.access() : undefined
    const voiceId = voiceAccess?.voiceId
    if (asVoice && !voiceId) this.log.warn('tool.reply_voice_unconfigured', { turn: at.turnId })
    // s1 不认方括号：语音桥会把情绪、语气提示变成方括号前缀，s1 照念出来，所以这两样不带（约定 v1.1 5.14.5 第 6 条）
    const s1 = voiceAccess !== undefined && this.voiceModel(voiceAccess) === 's1'
    const voice = voiceId ? (t: string) => this.media.synthesize(t, voiceId, s1 ? undefined : str(args.voice_emotion), s1 ? undefined : str(args.voice_instruct), voiceAccess?.voiceModel) : undefined
    const voiceTexts = voice && typeof args.voice_text === 'string' && args.voice_text.trim() ? args.voice_text.split(/\n\s*\n/).map(x => x.trim()) : undefined
    const skipFiles = new Set(this.ledger.sentFilesInChain(at.rootId, cross ? target : undefined))
    const sending = this.sender.send({ chatId: target, turnId: at.turnId, callSeq: at.replyCalls, text, files, replyTo, skipTexts: already, skipFiles, voice, voiceTexts, ...(cross ? { logChat: maskChatId(target) } : {}) })
      .then(results => {
        const d = describeResults(results)
        if (!cross && results.some(r => r.halted)) this.replyHaltedRoots.add(at.rootId)
        // 跨聊天送达不算「回复了当前聊天」：不累加当前轮的已回复计数，也不清沉默标记
        if (!cross) {
          at.delivered += d.delivered
          if (d.delivered > 0 && at.silent) { this.ledger.clearSilent(at.rootId); at.silent = false }
        }
        this.log.info('tool.reply', { turn: at.turnId, parts: results.length, delivered: d.delivered, duplicates: results.filter(r => r.state === 'duplicate').length, ...(cross ? { dst: maskChatId(target) } : {}), ...(voice ? { voice: true } : {}) })
        if (!cross) return { text: d.text, isError: d.isError }
        // 跨聊天：文案必须让模型知道哪个聊天收到了什么，避免它以为这就算回过了、或者重发已经送达的段
        const delivered = results.filter(r => r.state === 'sent').length
        const failed = results.some(r => r.state === 'failed' || r.state === 'skipped')
        let out = d.text
        if (delivered === 0) {
          // 「没收到」只在确实有段失败时说。ambiguous（可能已送达）和 duplicate（这一轮已经发过）
          // 都不是「没收到」，d.text 已经写清楚了，再补一句跨聊天断言就会自相矛盾
          if (failed) out += '\n\n目标聊天没有收到，可能是群号不对、被移出或拉黑。不要告诉对方已经发了。'
          else if (results.length > 0 && results.every(r => r.state === 'duplicate')) out += `\n\n目标聊天（${maskChatId(target)}）这一轮已经收到过这些内容，没有重复发送。`
        } else {
          out += `\n\n这条发到了另一个聊天（${maskChatId(target)}），当前聊天里的人看不到。如果当前聊天的人在等回复，可以再回一句。`
          if (failed) out += '\n有段落发送失败，已经送达的那几段不要重发。'
        }
        if (wantedReplyTo) out += '\n跨聊天时 reply_to 已忽略（消息编号只属于当前聊天）。'
        return { text: out, isError: d.isError }
      })
      .finally(() => { at.toolsInFlight--; at.lastProgressAt = Date.now() })
    // dsh 等一次工具调用最多 60 秒，超时模型会以为没发出去、再发一遍（真机 M4 问题 3）。发得慢就先告诉它"在发了"，后台接着发
    const first = await Promise.race([sending, sleep(this.cfg.gw.replyReturnMs).then(() => null)])
    if (first) return { text: first.text, isError: first.isError }
    this.log.info('tool.reply_slow', { turn: at.turnId, ...(cross ? { dst: maskChatId(target) } : {}) })
    let slow = '正在发送（图片或语音比较大，需要一点时间），对方会陆续收到。不要再用 reply 重发这些内容；说完了就结束这一轮。'
    if (cross) {
      slow += `\n这条在发往另一个聊天（${maskChatId(target)}），当前聊天里的人看不到。`
      if (wantedReplyTo) slow += '\n跨聊天时 reply_to 已忽略（消息编号只属于当前聊天）。'
    }
    return { text: slow }
  }

  /** 只读：列出这个 bot 登记过的聊天（reply 的 chat_id 只能填这些）。不发送任何消息、不写账本 */
  async toolChats(ctx: { chatId: string; segmentId: number }): Promise<{ text: string; isError?: boolean }> {
    // 和其它工具一致：写摘要那一轮所有工具都锁住（本工具只读，但保持一致更不容易出错）
    const at = this.activeFor(ctx.chatId, ctx.segmentId)
    if (at?.mode === 'summary') return LOCKED
    const access = readAccess(this.cfg.channelDir)
    if (!access) {
      this.log.warn('tool.list_chats', { ok: false, reason: 'config' })
      return { text: '聊天登记表读不出来（access.json 缺失或格式坏了），现在没法列出可发送的聊天。[E_CONFIG]', isError: true }
    }
    const seen = readSeenGroups(join(this.cfg.stateDir, 'groups-seen.json'))
    const tail = (id: string) => (id.length > 4 ? id.slice(-4) : id)
    // 群名是别人写的（群管理员可改）＝ 不可信输入：去掉控制字符、截断，避免把提示词注入原样送进模型上下文
    const cleanName = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 40)
    const chats: { chat_id: string; kind: 'group' | 'dm'; name: string; current: boolean }[] = []
    const listed = new Set<string>()
    if (this.features.groups) {
      for (const key of Object.keys(access.groups)) {
        const id = key.trim()
        if (!/^-[1-9]\d{0,19}$/.test(id) || listed.has(id)) continue
        listed.add(id)
        const title = seen[id]?.title
        const name = title ? cleanName(title) : ''
        chats.push({ chat_id: id, kind: 'group', name: name || `群 尾号${tail(id)}`, current: id === ctx.chatId })
      }
    }
    for (const entry of access.allowFrom) {
      const id = String(entry).trim()
      // 私聊号不带负号：allowFrom 里混进的群号不列出来（reply 对它也只查 groups，列了也发不出去）
      if (!/^[1-9]\d{0,19}$/.test(id) || listed.has(id)) continue
      listed.add(id)
      chats.push({ chat_id: id, kind: 'dm', name: `私聊 尾号${tail(id)}`, current: id === ctx.chatId })
    }
    this.log.info('tool.list_chats', { ok: true, groups_enabled: this.features.groups, count: chats.length })
    return { text: JSON.stringify({ groups_enabled: this.features.groups, chats }) }
  }

  async toolReact(args: Record<string, unknown>, ctx: { chatId: string; segmentId: number }) {
    const at = this.activeFor(ctx.chatId, ctx.segmentId)
    if (!at) return { text: '这一轮已经结束。', isError: true }
    if (at.mode === 'summary') return LOCKED
    const mid = Number(args.message_id)
    const emoji = typeof args.emoji === 'string' ? args.emoji.trim() : ''
    if (!Number.isInteger(mid) || mid <= 0 || !emoji) return { text: '需要 message_id 和 emoji。', isError: true }
    const outId = this.ledger.outboundIntent({ chatId: at.chatId, turnId: at.turnId, part: 0, kind: 'reaction', text: emoji, replyTo: mid })
    try {
      await this.api.setMessageReaction(at.chatId, mid, emoji)
      this.ledger.outboundResult(outId, 'sent')
      return { text: '已加上表情。' }
    } catch (e) {
      this.ledger.outboundResult(outId, 'failed', { error: safeError(e) })
      return { text: '没加上（可能这个表情 Telegram 不支持，或者消息编号不对）。', isError: true }
    }
  }

  /** 表情包：list 由 StickerService 同步读库；send 要上传文件，算一次"占着"，别让看门狗把这一轮当卡住 */
  async toolSticker(args: Record<string, unknown>, ctx: { chatId: string; segmentId: number }) {
    const at = this.activeFor(ctx.chatId, ctx.segmentId)
    if (!at) return { text: '这一轮已经结束，消息没有发出。', isError: true }
    if (at.mode === 'summary') return LOCKED
    at.lastProgressAt = Date.now()
    const action = str(args.action) ?? 'list'
    if (action === 'list') return this.stickers.list(args)
    if (action !== 'send') return { text: 'action 只能是 list 或 send。', isError: true }
    // 网关正在停止：同 reply 的段一样拦下不发，并记进同一个判断（一段都没送达时入站放回队列）
    if (this.sender.isHalted) {
      this.replyHaltedRoots.add(at.rootId)
      return { text: '网关正在停止，这条表情包没有发出去，对方没看到。', isError: true }
    }
    at.toolsInFlight++
    try {
      return await this.stickers.send(at.chatId, at.turnId, args)
    } finally {
      at.toolsInFlight--
      at.lastProgressAt = Date.now()
    }
  }

  async toolRemember(args: Record<string, unknown>, ctx: { chatId: string; segmentId: number }) {
    const at = this.activeFor(ctx.chatId, ctx.segmentId)
    if (!at) return { text: '这一轮已经结束。', isError: true }
    if (at.mode === 'summary') return LOCKED
    const text = (typeof args.text === 'string' ? args.text : '').replace(/\s+/g, ' ').trim()
    if (!text) return { text: 'text 不能为空。', isError: true }
    if (text.length > 300) return { text: '太长了，请压缩成一两句话再记。', isError: true }
    const date = new Intl.DateTimeFormat('sv-SE', { timeZone: this.cfg.gw.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
    try {
      const r = await this.memory.append(text, date)
      if (r.added) this.ledger.addMemory(at.chatId, text)
      this.log.info('tool.remember', { turn: at.turnId, chars: text.length, added: r.added })
      return { text: r.added ? '记下了。' : '这件事之前已经记过了。' }
    } catch (e) {
      this.log.error('tool.remember_failed', { err: safeError(e) })
      return { text: '这次没记上（写文件出错）。', isError: true }
    }
  }

  async toolLife(op: 'guide' | 'image' | 'moments', args: Record<string, unknown>, ctx: { chatId: string; segmentId: number }) {
    const at = this.activeFor(ctx.chatId, ctx.segmentId)
    if (!at) return { text: '这一轮已经结束。', isError: true }
    if (at.mode === 'summary') return LOCKED
    at.lastProgressAt = Date.now()
    if (op === 'guide') return this.actions.imageGuide()
    at.toolsInFlight++
    try {
      return op === 'image' ? await this.actions.generateImage(at.chatId, args) : await this.actions.moments(args)
    } finally {
      at.toolsInFlight--
      at.lastProgressAt = Date.now()
    }
  }

  async toolCommit(op: 'create' | 'list' | 'cancel' | 'done', args: Record<string, unknown>, ctx: { chatId: string; segmentId: number }) {
    const at = this.activeFor(ctx.chatId, ctx.segmentId)
    if (!at) return { text: '这一轮已经结束。', isError: true }
    if (at.mode === 'summary') return LOCKED
    if (op === 'list') return this.commitments.list(at.chatId)
    if (op === 'create') return this.commitments.create(at.chatId, args)
    if (op === 'done') return this.commitments.done(at.chatId, args)
    const r = this.commitments.cancel(at.chatId, args)
    // 到点提醒的这一轮里取消了这件事：等于选择这次不开口，不再追一句"你还没回复"
    const c = this.ledger.commitment(Number(String(args.id ?? '').replace(/^#/, '')))
    if (!r.isError && c?.inbound_id && this.ledger.inbound(c.inbound_id)?.turn_id === at.turnId && this.ledger.deliveredInChain(at.rootId) === 0) {
      this.ledger.markSilent(at.turnId, 'commitment cancelled')
      at.silent = true
    }
    return r
  }

  async toolSilent(args: Record<string, unknown>, ctx: { chatId: string; segmentId: number }) {
    const at = this.activeFor(ctx.chatId, ctx.segmentId)
    if (!at) return { text: '这一轮已经结束。', isError: true }
    if (at.mode === 'summary') return LOCKED
    if (this.ledger.deliveredInChain(at.rootId) > 0) return { text: '这一轮你已经回复过对方了，不需要再调用 stay_silent，直接结束这一轮就好。' }
    // 网关正在停止、这一串的回复已被拦下：不算"选择不回"（不记沉默），入站随后按被拦下放回队列
    if (this.sender.isHalted && this.replyHaltedRoots.has(at.rootId)) return { text: '网关正在停止，直接结束这一轮即可。' }
    const reason = typeof args.reason === 'string' ? args.reason : ''
    this.ledger.markSilent(at.turnId, reason || '(未写原因)')
    at.silent = true
    this.log.info('tool.stay_silent', { turn: at.turnId })
    return { text: '好的，这次不回复。' }
  }

  // ─── 生命周期 ───

  start(): void {
    // 崩溃重来的次数上限和报错重试一致：最多重来 maxTurnRetries 次（共 maxTurnRetries + 1 次）
    const rep = this.ledger.recoverOnStartup(this.cfg.gw.maxTurnRetries + 1)
    // 启动回收把段作废了：和运行中的作废路径一样清水位，否则新段不会重注群近况/群图
    for (const segId of rep.abandonedSegments) {
      const chatId = this.ledger.segment(segId)?.chat_id
      if (chatId) void this.resetCrossChatWatermarks(chatId)
    }
    if (rep.crashedTurns.length || rep.abortedTurns.length || rep.ambiguousOutbound.length) {
      this.log.warn('recovery', { crashed: rep.crashedTurns.length, aborted: rep.abortedTurns.length, requeued: rep.requeued.length, settled: rep.settled.length, abandoned_segments: rep.abandonedSegments.length, ambiguous_outbound: rep.ambiguousOutbound.length })
    }
    this.fingerprint = restartFingerprint(this.patchInput())
    this.checkDshVersion()
    // 上次网关被强杀时，正在处理一轮的 dsh 不会马上退出（Windows 上子进程也不会跟着父进程结束）。启动时就清理，不等下一条消息。
    this.reaping = this.dsh.reapStale(this.dshSpec()).catch(e => this.log.warn('dsh.reap_failed', { err: safeError(e) }))
    this.configMtime = mtime(this.cfg.configPath)
    this.personaMtime = mtime(this.personaPath())
    this.watchedKey = this.watchKey()
    const g = this.cfg.gw
    this.timers.push(setInterval(() => this.watchConfig(), g.configPollMs))
    this.timers.push(setInterval(() => void this.probe(), g.probeMs))
    this.timers.push(setInterval(() => this.watchHealth(), Math.min(10_000, g.heartbeatMs)))
    // 被晾之后追问属于"生活作息"：开关关着就不跑（约定 v1.1 5.19）
    this.timers.push(setInterval(() => { if (this.features.life) void this.situation.get().then(() => this.hang.tick()).catch(e => this.log.error('hang.tick_failed', { err: safeError(e) })) }, g.hangTickMs))
    void this.situation.get()
    for (const chatId of this.ledger.chatsWithPending()) this.schedule(chatId)
    this.api.link.onChange = (state, ms) => this.onLinkChange(state, ms)
    // 线路通着、却有段连接前就失败记了 unsent：不会有"恢复"来触发补发，走同一条补发检查路径
    this.sender.onUnsentWhileUp = () => { if (!this.stopping) this.scheduleResend() }
    // LinkMonitor 刚建好时默认"通"，断网期间重启要等 90 秒才判得出不通。先探一次（getMe）拿到真实状态，
    // 再开始约定巡检、安排启动补发检查：探测失败就已进入不通（onLinkChange 记 telegram.link_down），
    // 这时不补发、约定到点按不通延后，等恢复那一刻再由 onLinkChange 安排补发
    void this.api.link.probeNow().then(state => {
      if (this.stopping) return
      this.timers.push(setInterval(() => void this.situation.get().then(() => this.commitments.tick()).catch(e => this.log.error('commitment.tick_failed', { err: safeError(e) })), this.cfg.gw.commitPollMs))
      // 断网期间重启过、启动时线路已通：同样等一会儿做一次补发检查（行为清单 #17）
      if (state === 'up') this.scheduleResend()
    })
  }

  /** 线路翻转（LinkMonitor 回调，在 call() 里同步触发）：记日志；恢复时先发攒着的主人通知，再安排补发检查 */
  private onLinkChange(state: 'up' | 'down', ms: number): void {
    const now = Date.now()
    if (state === 'down') {
      this.log.warn('telegram.link_down', { since_reach_ms: ms })
      this.lastOutage = { from: now - ms, to: null }
      return
    }
    this.log.info('telegram.link_up', { down_ms: ms })
    this.lastOutage = { from: this.lastOutage?.from ?? now - ms, to: now }
    if (this.stopping) return
    // 放到下一拍：不在那次请求的 finally 里发消息
    setTimeout(() => {
      if (this.stopping) return
      void this.flushHeldNotices().catch(e => this.log.warn('notify_owner_failed', { err: safeError(e) }))
      this.scheduleResend()
    }, 0)
  }

  /** outage_resend_delay_ms 后（到时仍通）做一次补发检查，并顺手查一次约定（断线时延后的约定不用等下一个 30 秒） */
  private scheduleResend(): void {
    if (this.resendTimer) clearTimeout(this.resendTimer)
    this.resendTimer = setTimeout(() => {
      this.resendTimer = null
      if (this.stopping || this.api.link.state !== 'up') return
      try {
        this.outage.run(Date.now(), this.lastOutage)
      } catch (e) {
        this.log.error('outage.resend_failed', { err: safeError(e) })
      }
      void this.situation.get().then(() => this.commitments.tick()).catch(e => this.log.error('commitment.tick_failed', { err: safeError(e) }))
    }, this.cfg.gw.outageResendDelayMs)
  }

  private pendingHints(chatId: string): string[] {
    try { const v = JSON.parse(this.ledger.getMeta(`hints:${chatId}`) || '[]'); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [] } catch { return [] }
  }

  /**
   * 对方发来消息的这一轮，附带几行"生活状态"：关系数值的提示（relationship.json 的 prompt_snippet）、
   * 她此刻在干什么、被晾之后迟到的反应（带完即清）。
   * 私聊每条都带前两行，与 claude 大脑（dispatcher/worker-manager.ts 给真人私聊加的前缀）一致；
   * 群里照旧只在新会话开头和内容变了时带。
   */
  /** 私聊时准备"群里近况"（M5）：这个 bot 在的群里，上次带过之后又有人说话了，就带最近几句（最多 30 句，只看 48 小时内）。
   *  会话按聊天分开（群里的话不进私聊会话），只靠这一小段让它接得上话。
   *  带图的行把图紧跟在该行后面（最多 3 张、2 MiB、边长 2048，读不到只留 [图片]）。
   *  水位不在这里落盘：返回 pendingMeta，由 runBatch 在首次内容 prompt 成功后统一写。 */
  private planGroupRecap(chatId: string): GroupRecapPlan | null {
    if (!this.groups || !this.features.groups || isGroupChat(chatId)) return null
    const key = `group_recap:${chatId}`
    const now = Date.now()
    const windowStart = now - GROUP_RECAP_WINDOW_MS
    const stored = Number(this.ledger.getMeta(key) || 0)
    const watermark = Number.isFinite(stored) && stored > 0 ? stored : undefined
    // since 的 after 只做粗筛（窗口起点）；水位和"水位在未来"的重置统一交给 selectRecapRows。
    // since 也会返回纯图片/无文本的行；同一条群消息可能被多只 bot 各记一遍，近况里同一句只说一次。
    const rows = dedupTranscriptLines(Object.keys(this.access().groups).map(k => k.trim()).flatMap(g => this.groups!.since(g, windowStart, GROUP_RECAP_LIMIT))
      .filter(r => r.text.trim() || typeof r.image_path === 'string'))
    const self = (r: TranscriptLine): boolean => r.is_bot && r.from_username === this.botUsername
    const who = (r: TranscriptLine): string => self(r) ? '你' : !r.is_bot && r.from_id === chatId ? '对方' : (r.from_name || r.from_username || '群友')
    const body = (r: TranscriptLine): string => {
      const t = r.text.replace(/\s+/g, ' ').trim().slice(0, 100)
      // 只说"有图片这条消息"，不评价看得到看不到——写"看不到"会让模型主动汇报「我看不到群图」
      return t || RECAP_IMAGE_PLACEHOLDER
    }
    const recapRows: GroupRecapRow[] = rows
      // 未来时间戳的行还没发生：不选、绝不把水位推到未来
      .filter(r => Date.parse(r.ts) <= now)
      .map(r => ({
        ts: Date.parse(r.ts),
        from: self(r) ? 'bot' : 'owner',
        who: who(r),
        text: body(r),
        imagePath: typeof r.image_path === 'string' ? r.image_path : undefined,
        attachment_kind: r.attachment_kind,
        key: dedupGroupKey(r) ?? String(r.message_id),
      }))
    const picked = selectRecapRows(recapRows, windowStart, GROUP_RECAP_LIMIT, watermark)
    if (picked.length === 0) return null
    // 白名单为空时连 realpath 都不做：只出文字
    const read = this.sharedReadDirs.length === 0
      ? () => ({ ok: false as const, reason: 'outside_allowlist' })
      : (path: string) => readSharedImage(path, this.sharedReadDirs, MAX_RECAP_IMAGE_BYTES, { maxSide: MAX_RECAP_IMAGE_SIDE })
    const built = buildGroupRecapBlocks(picked, read)
    if (!built) return null
    const blocks: Block[] = built.blocks.map(b => b.type === 'image' ? { imageData: b.data, mimeType: b.mimeType } : b.text)
    // 认领范围：picked 中带 image_path 的行，但「尝试读过、读失败」的不认领——
    // 留给 groupImages 按它自己的 8 MiB 老规则再试一次（能力不回归）；它读到失败也会 consumed，不会反复重试。
    // document/形状不合格/超过 3 张没尝试的行照常认领（这些行换通道也附不上/不该再附）。
    const handledKeys = new Set(picked
      .filter(r => r.imagePath !== undefined && r.key !== undefined && !built.unreadKeys.has(r.key))
      .map(r => r.key))
    this.log.info('group.recap', { chat: chatId, lines: picked.length, images: built.seenReals.size })
    return { blocks, handledKeys, seenReals: built.seenReals, pendingMeta: { key, value: String(picked[picked.length - 1]!.ts) } }
  }

  /**
   * 群回合附带"和主人的私聊近况"（cross-chat-recap）：与该 bot 主人的私聊，最近 20 句、24 小时内，
   * 水位按群记（dm_recap:<群 id>，每群各一份），带过的不重复带。
   *
   * 数据源是送达账本（群记录里没有私聊）：inbound 的真实用户消息 + outbound 真正送达的回复。
   * 隐私：群里其他人能看到 bot 说的话。buildRecapText 的第一行与「别原样念出来」的约束是硬要求；
   * 只注入文字，没有文字的行（纯图片附件）由 recentChatRows 跳过。读失败/没记录返回 null，不中断回合。
   */
  private dmRecap(chatId: string): string | null {
    if (!this.groups || !this.features.groups || !isGroupChat(chatId)) return null
    const dmId = this.cfg.gw.owners[0]
    if (!dmId || dmId === chatId) return null
    const key = `dm_recap:${chatId}`
    const windowStart = Date.now() - DM_RECAP_WINDOW_MS
    const stored = Number(this.ledger.getMeta(key) || 0)
    const watermark = Number.isFinite(stored) && stored > 0 ? stored : undefined
    try {
      // 账本按时间窗粗筛（水位与"水位在未来"的重置在 selectRecapRows 里处理）
      const rows = this.ledger.recentChatRows(dmId, windowStart, DM_RECAP_LIMIT)
      const picked = selectRecapRows(rows, windowStart, DM_RECAP_LIMIT, watermark)
      const text = buildRecapText(picked)
      if (!text) return null
      this.ledger.setMeta(key, String(picked[picked.length - 1]!.ts))
      this.log.info('dm.recap', { chat: chatId, lines: picked.length })
      return text
    } catch (e) {
      this.log.warn('dm.recap_failed', { chat: chatId, err: safeError(e) })
      return null
    }
  }

  /**
   * 群记录里别人发的图：水位之后、30 分钟内，最多 2 张，附在这一轮文字之后。
   * 路径来自别的程序（不可信）：形状、白名单、普通文件、大小、读取任一项不满足都静默当没有图，
   * 日志只记固定枚举原因与消息编号，不记路径、不记原始错误串。
   * 水位不在这里落盘：返回 pendingMeta，由 runBatch 在首次内容 prompt 成功后统一写。
   * skipKeys / initialSeenReal 来自私聊回合的群近况：它已经认领/读过的行和 realpath 不再重复处理。
   */
  private groupImages(chatId: string, o: { skipKeys?: ReadonlySet<string | number>; initialSeenReal?: ReadonlySet<string> } = {}): { blocks: Block[]; pendingMeta: PendingMeta | null } {
    if (!this.groups || this.sharedReadDirs.length === 0) return { blocks: [], pendingMeta: null }
    // 私聊回合也附群图：否则私聊里被问「群里那张图是什么」时，上下文里连图带描述都没有，模型只能编
    // （2026-10-27 真机：编出「白瓷小杯子装草莓冻」）。群与私聊各用一份水位——群里看过的图，
    // 被问到时私聊里仍要能再看一次；同一张图在同一侧仍然只给一次。
    const dm = !isGroupChat(chatId)
    const key = dm ? `group_images_dm:${chatId}` : `group_images:${chatId}`
    const now = Date.now()
    const watermark = parseWatermark(this.ledger.getMeta(key))
    let pendingMeta: PendingMeta | null = null
    if (watermark.after > now) {
      // 旧版本可能把水位推到了未来：一次性重置到窗口起点，内容 prompt 成功后写回。
      // 只 clamp 不写回的话，after=now 取不到行、advanced=false 又不落盘，这个群会永久不可读
      watermark.after = now - GROUP_IMAGE_WINDOW_MS
      watermark.ids = []
      pendingMeta = { key, value: watermarkJson(watermark) }
    }
    const after = Math.min(Math.max(watermark.after, now - GROUP_IMAGE_WINDOW_MS), now)
    let lines: TranscriptLine[]
    try {
      // 私聊：把该 bot 所有群的记录合起来看（水位是全局时间点，多群共用一个 after）
      const chats = dm ? Object.keys(this.access().groups).map(k => k.trim()).filter(Boolean) : [chatId]
      lines = chats.flatMap(g => this.groups!.since(g, after - 1, GROUP_IMAGE_SCAN_LIMIT))
    } catch { return { blocks: [], pendingMeta } }
    // v1.4：同一条真人消息可能被多只 bot 各记一遍，读侧统一用 dedupTranscriptLines 收敛
    // （chat_id + ts取整 + from_id 分组，组内按 observed_by 取行数最多那组）。
    // 它返回的结果已按 ts 升序——consumeSharedImages 靠数组顺序推进水位，顺序必须对。
    lines = dedupTranscriptLines(lines)
    const res = consumeSharedImages({
      lines, watermark, botUsername: this.botUsername, max: MAX_GROUP_IMAGES_PER_TURN, now,
      skipKeys: o.skipKeys, initialSeenReal: o.initialSeenReal,
      read: path => readSharedImage(path, this.sharedReadDirs, MAX_SHARED_IMAGE_BYTES),
      onSkip: (line, reason) => this.log.info('group_image.skipped', { chat: chatId, message_id: line.message_id, reason }),
    })
    if (res.selfCheckUnavailable && !this.selfCheckNoted.has(chatId)) {
      this.selfCheckNoted.add(chatId)
      this.log.warn('group_image.self_check_unavailable', { chat: chatId })
    }
    if (res.advanced) pendingMeta = { key, value: watermarkJson(res.watermark) }
    if (res.picks.length) this.log.info('group_image.attached', { chat: chatId, count: res.picks.length })
    return { blocks: res.picks.map(p => ({ imageData: p.data, mimeType: p.mimeType })), pendingMeta }
  }

  /**
   * 取这个私聊挂着的电话记录（voicecall-dsh 方案 ①.5）：收下超过 72 小时的作废（几天后再把「通过电话」当新鲜事说不对），
   * 剩下的只留最新 HELD_MAX 条、更早的标 dropped，免得攒多了把一轮提示撑大。返回要交给模型的那几条；它们不进 turns.inbound_ids，
   * 不参与这一轮的结算与重试，只在首次内容提示成功时单独改 done。
   */
  private takeHeld(chatId: string): InboundRow[] {
    const rows = this.ledger.heldFor(chatId)
    if (rows.length === 0) return []
    const cutoff = Date.now() - HELD_TTL_MS
    const expired = rows.filter(r => r.received_at < cutoff)
    const fresh = rows.filter(r => r.received_at >= cutoff)
    const superseded = fresh.slice(0, Math.max(0, fresh.length - HELD_MAX))
    const keep = fresh.slice(superseded.length)
    if (expired.length) this.ledger.settleInbound(expired.map(r => r.id), 'dropped', 'call record expired')
    if (superseded.length) this.ledger.settleInbound(superseded.map(r => r.id), 'dropped', 'superseded by newer call records')
    this.log.info('call.context', { chat: chatId, rows: keep.length, dropped: expired.length + superseded.length })
    return keep
  }

  /** 两阶段水位的第二阶段：内容 prompt 成功后统一落盘。逐键处理：一个键写失败不影响另一个，
   *  写失败的水位下轮重新计划（宁可重复，不永久丢）。 */
  private commitPendingMetas(chatId: string, metas: readonly PendingMeta[]): void {
    for (const m of metas) {
      try { this.ledger.setMeta(m.key, m.value) } catch (e) {
        this.log.warn('recap.watermark_failed', { chat: chatId, key: m.key, err: safeError(e) })
      }
    }
  }

  /**
   * 停止期间一轮不落定、入站放回队列（停用不算失败，不记尝试）：段作废（下次开新段、用账本补前情），
   * 本轮取走的承诺提示写回（新记忆提示的水位跟着作废的段走，不回退），
   * 本串更早的轮已记成看过的电话记录改回待带（会话作废后新段的前情不含它）
   */
  private requeueForStop(chatId: string, seg: SegmentRow, ids: number[], o: { reason: string; commitHints: string[]; held: InboundRow[]; heldSettled: boolean }): void {
    this.abandonSegment(seg, o.reason)
    this.loaded.delete(seg.session_id ?? '')
    if (o.commitHints.length) this.ledger.setMeta(`hints:${chatId}`, JSON.stringify([...o.commitHints, ...this.pendingHints(chatId)]))
    if (o.heldSettled) this.ledger.settleInbound(o.held.map(r => r.id), 'held', 'call context unseen (segment abandoned by stop)')
    this.ledger.requeueInbound(ids, { countAttempt: false })
  }

  /**
   * 段被作废（上下文丢了）：关段并清四个跨聊天水位，否则新段因水位还在不会重注群近况/群图。
   * 只用于「作废」路径；正常换段走 rollSegment（它自己会清），别在还要继续用段的地方调。
   */
  private abandonSegment(seg: SegmentRow, reason: string): void {
    this.ledger.closeSegment(seg.id, 'abandoned', reason)
    void this.resetCrossChatWatermarks(seg.chat_id)
  }

  /**
   * 换段后清掉四个跨聊天水位：群近况、群图（私聊/群）、私聊近况。
   * /compact 的种子只有私聊摘要与最近私聊原话，群近况和群图从来不在其中；自动换段同理。
   * 挂在「换段」这个动作上（rollSegment + cmdClear），而不是列入口清单，才覆盖所有丢上下文的路径。
   */
  async resetCrossChatWatermarks(chatId: string): Promise<void> {
    const keys = [`group_recap:${chatId}`, `group_images_dm:${chatId}`, `group_images:${chatId}`, `dm_recap:${chatId}`]
    for (const key of keys) {
      try { this.ledger.deleteMeta(key) } catch (e) { this.log.warn('recap.watermark_reset_failed', { chat: chatId, err: safeError(e) }) }
    }
  }

  /** 此刻生效的生图引擎（约定 v1.1 5.21）：配置写 off 就不生图；设了 gateway.global_cfg 就每次现读共用开关，读不到退回 image_provider */
  private imageEngine(): string {
    return effectiveEngine(this.cfg.gw.imageProvider, this.globalCfg())
  }
  /** 壳的全局配置（gateway.global_cfg）的读取器：生图开关、全局语音模型都在里面；没设为 null */
  private globalCfg(): ImageSwitch | null {
    const p = this.cfg.gw.globalCfg ? expandHome(this.cfg.gw.globalCfg) : null
    if (p && this.imgSwitch?.path !== p) this.imgSwitch = new ImageSwitch(p, this.log)
    return p ? this.imgSwitch : null
  }
  private imgSwitch: ImageSwitch | null = null
  /** 这只 bot 生效的语音模型（约定 v1.1 5.14.5 第 7 条） */
  private voiceModel(access = this.access()): string {
    return effectiveVoiceModel(access.voiceModel, this.globalCfg()?.doc() ?? null)
  }

  private lifeLines(chatId: string, segmentId: number, fresh: boolean): string[] {
    const out: string[] = []
    const every = !isGroupChat(chatId)
    const f = this.features
    try {
      // 关系进展、生活作息关着（约定 v1.1 5.19）：关系状态那句、"她此刻在干什么"和被晾的迟到反应都不带
      const snippet = f.relationship ? JSON.parse(readFileSync(join(this.cfg.channelDir, 'relationship.json'), 'utf8'))?.prompt_snippet : null
      if (typeof snippet === 'string' && snippet.trim()) {
        const k = `rel_seen:${segmentId}`
        if (every || fresh || this.ledger.getMeta(k) !== snippet) { out.push(`⟦关系状态⟧ ${snippet.trim()}`); this.ledger.setMeta(k, snippet) }
      }
    } catch {}
    const situ = f.life ? situLine(this.situation.current()) : null
    if (situ && (every || fresh || this.ledger.getMeta(`situ_seen:${chatId}`) !== situ)) { out.push(situ); this.ledger.setMeta(`situ_seen:${chatId}`, situ) }
    // 持续中的事（例假、生病这类）：只查真人私聊；功能开关 life 关着不查；同一事件同一聊天只带一次
    let ongoing = 0
    if (f.life && every && this.cfg.lifeId) {
      const dbPath = process.env.BOTLIFE_STATE_DB || (this.cfg.gw.botlifeDb ? expandHome(this.cfg.gw.botlifeDb) : null)
      const evs = queryOngoingEvents(dbPath, this.cfg.lifeId, Date.now(), this.cfg.gw.timezone)
      // 先滤掉已经注入过的，再取最新 3 条：SQL 不 LIMIT，避免旧事件被前面已见的行永久挡住
      const unseen = evs.filter(e => !this.ledger.getMeta(`ongoing_seen:${chatId}:${e.name}:${e.startedAt}`)).slice(0, MAX_ONGOING_EVENTS)
      if (unseen.length) {
        out.push(ongoingLine(unseen))
        for (const e of unseen) this.ledger.setMeta(`ongoing_seen:${chatId}:${e.name}:${e.startedAt}`, '1')
        ongoing = unseen.length
      }
    }
    const late = f.life ? takeHangArchive(this.cfg.stateDir, chatId) : null
    if (late) out.push(hangText(late))
    if (out.length) this.log.info('life.lines', { chat: chatId, relationship: out.some(l => l.startsWith('⟦关系状态')), situation: !!situ && out.includes(situ), ongoing, late: !!late })
    return out
  }

  /** 程序自己往某个聊天里塞一条要模型处理的消息（承诺到期、被晾追问）。重复的 key 不会再塞。返回账本 id。 */
  injectSynthetic(chatId: string, text: string, key: string, meta: Record<string, unknown>): number | null {
    const r = this.ledger.insertInbound({ ukey: `int:${key}`, chatId, kind: 'synthetic', text, ts: Date.now(), meta })
    if (!r.inserted) return null
    this.schedule(chatId)
    return r.id
  }

  /** 开始停止（Ctrl+C 时 dsh 和网关同时收到信号）：dsh 退出算正常，没开始发的段不再发 */
  beginStop(): void {
    this.stopping = true
    this.dsh.expectExit()
    this.sender.halt()
  }

  async stop(waitMs = this.cfg.gw.stopWaitMs): Promise<void> {
    const startedAt = Date.now()
    this.beginStop()
    for (const t of this.timers) clearInterval(t)
    if (this.resendTimer) { clearTimeout(this.resendTimer); this.resendTimer = null }
    for (const st of this.chats.values()) if (st.timer) clearTimeout(st.timer)
    // 不打断正在生成的回复：等它们结束（有上限）
    const end = Date.now() + waitMs
    while (this.runningCount > 0 && Date.now() < end) await sleep(100)
    // 必须在停 dsh 之前定下：dsh 一退，还在等回复的回合会按"模型崩溃"自行结束，抢在收尾前把轮写成别的结果
    if (this.runningCount > 0) this.handedToStopSettle = true
    // 停 dsh 用剩余预算：它最多等两段（关输入后、SIGTERM 后）再强杀，每段取剩余的一半，留出收尾和关账本的余量
    const left = STOP_BUDGET_MS - STOP_SETTLE_RESERVE_MS - (Date.now() - startedAt)
    await this.dsh.stop(Math.max(STOP_DSH_MIN_GRACE_MS, Math.min(DSH_STOP_GRACE_MS, Math.floor(left / 2))))
  }

  /** 停止收尾（engine.stop 之后、关账本之前调用）：到点没结束的轮按启动补救的同一套规则落定，免得停用期间一直挂着"进行中" */
  settleOnStop(): RecoveryReport {
    this.handedToStopSettle = true
    const rep = this.ledger.settleOnStop()
    // 和启动补救一样：段作废了就清群近况水位，否则下次的新段不会重注群近况/群图
    for (const segId of rep.abandonedSegments) {
      const chatId = this.ledger.segment(segId)?.chat_id
      if (chatId) void this.resetCrossChatWatermarks(chatId)
    }
    return rep
  }

  private personaPath(): string { return join(this.cfg.channelDir, 'CLAUDE.md') }

  /** access.json（语言两键，11.4）与 skills/<名>/SKILL.md（11.5）的修改时间、inode、大小；只用来判断要不要重算指纹 */
  private watchKey(): string {
    const skillDir = join(this.cfg.channelDir, 'skills')
    let names: string[] = []
    try { names = readdirSync(skillDir).sort() } catch {}
    // 壳的全局配置也盯着：全局语音模型换成或换掉 s1 时运行规则要跟着变（约定 v1.1 5.14.5）
    const g = this.cfg.gw.globalCfg ? stamp(expandHome(this.cfg.gw.globalCfg)) : null
    return JSON.stringify([stamp(join(this.cfg.channelDir, 'access.json')), names.map(n => [n, stamp(join(skillDir, n, 'SKILL.md'))]), g])
  }

  private patchInput(): PatchInput {
    let persona = ''
    try { persona = readFileSync(this.personaPath(), 'utf8') } catch {}
    const skillDir = join(this.cfg.channelDir, 'skills')
    const access = this.access()
    return { persona, brain: this.brain, credentialsPath: this.cfg.credentialsPath, sessionsRoot: join(this.cfg.dshHome, 'sessions'), skillDir,
      languages: { text: access.textLanguage, voice: access.voiceLanguage }, skillsDigest: skillsDigest(skillDir), features: this.features,
      voiceModel: this.voiceModel(access) }
  }

  /** 读这只 bot 的功能开关；存储里有不是真假的值记一条警告。配置读不出时保留原来的开关（刚启动还没有才按缺省） */
  private readFeatures(): Features {
    const skillDir = join(this.cfg.channelDir, 'skills')
    const r = loadFeatures(this.cfg.configPath, skillDir)
    if (!r) {
      this.log.warn('features.unreadable', { path: 'configs/<bot>.yml', kept: this.features !== undefined })
      return this.features ?? readFeatures(undefined, skillDir).features
    }
    for (const w of r.warnings) this.log.warn('features.invalid', { detail: w })
    return r.features
  }

  /** 功能开关关掉的工具不给模型（约定 v1.1 5.19.1） */
  toolVisible(name: string): boolean {
    const f = this.features
    if (name === 'image_guide' || name === 'generate_image') return f.image
    if (name === 'sticker') return f.stickers
    if (name === 'moments') return f.moments
    return true
  }

  private harnessVersion(): string {
    try {
      return String(JSON.parse(readFileSync(join(this.cfg.harnessDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).version ?? '')
    } catch { return '' }
  }

  /** 装的 dsh 不是核对过的那一版：记一条日志，通知主人一次（每次网关启动一次） */
  private checkDshVersion(): void {
    const version = unverifiedDshVersion(this.harnessVersion(), !!this.cfg.gw.dshCommand)
    if (!version) return
    this.log.warn('dsh.version_unverified', { version })
    void this.notifyOwner('dsh-version', `dsh 的版本是 ${version}，这一版没有验证过。模型回空内容时网关可能认不出来，会多花请求。`)
  }

  dshSpec(): DshSpec {
    const input = this.patchInput()
    return {
      command: this.cfg.gw.dshCommand ?? defaultDshCommand(this.cfg.harnessDir),
      patchPath: join(this.cfg.dshHome, 'bot.patch.yml'),
      patchText: patchText(buildPatchRows(input)),
      cwd: this.cfg.workDir,
      env: buildDshEnv({ dshHome: this.cfg.dshHome, homeDir: this.cfg.homeDir, timezone: this.cfg.gw.timezone }),
      pidFile: join(this.cfg.stateDir, 'dsh.pid'),
      stderrLog: join(this.cfg.logsDir, 'dsh-stderr.log'),
    }
  }

  private async ensureDsh(): Promise<void> {
    if (this.restarting) await this.restarting
    // 正在启动中的 dsh：必须等它启动完再判断。启动期间 running 已为真（proc/conn 建好就真），
    // 但 promptKey / fingerprint 要等 start 返回后才更新；不等的话会拿"上一代的 promptKey"去比
    // "提示词变了没"，漏掉人设/路由变更的换段与交接摘要（CI Windows 慢启动窗口里抓到的竞态）。
    if (this.dshStarting) return this.dshStarting
    if (this.dsh.running) return
    // 正在停止：dsh 已不在（或即将被停），不再拉起
    if (this.stopping) throw new EngineStopping()
    const wait = this.dshNextTryAt - Date.now()
    if (wait > 0) throw new Error(`dsh restart backoff ${wait}ms`)
    this.dshStarting = (async () => {
      try {
        await this.reaping
        if (this.stopping) throw new EngineStopping()
        if (!existsSync(this.personaPath())) throw new Error(`persona file missing: ${this.personaPath()}`)
        const input = this.patchInput()
        await this.dsh.start(this.dshSpec())
        this.fingerprint = restartFingerprint(input)
        this.promptKey = promptFingerprint(input, this.harnessVersion())
        this.modelChoices = []
        this.effortCache.clear()
        this.loaded.clear()
        this.lastProbeOkAt = Date.now()
        this.dshBackoff.reset()
        this.dshFailures = 0
      } catch (e) {
        // 正在停止（启动途中开始停也算）：不算启动失败，不进退避、不通知主人
        if (e instanceof EngineStopping) throw e
        if (this.stopping) throw new EngineStopping()
        this.dshFailures++
        this.dshNextTryAt = Date.now() + this.dshBackoff.next()
        this.log.error('dsh.start_failed', { err: safeError(e), failures: this.dshFailures })
        if (this.dshFailures === 3) void this.notifyOwner('dsh-start', `模型进程连续 ${this.dshFailures} 次没能启动（${safeError(e).slice(0, 120)}）。消息都还在队列里，恢复后会补上。`)
        throw e
      } finally {
        this.dshStarting = null
      }
    })()
    return this.dshStarting
  }

  // ─── 调度 ───

  onInbound(chatId: string): void {
    const last = this.ledger.pendingFor(chatId).at(-1)
    if (last?.kind === 'user') this.hang.onInbound(chatId, last.received_at) // 对方回话了：取消还没发的追问
    this.schedule(chatId)
  }

  private chat(chatId: string): ChatState {
    let st = this.chats.get(chatId)
    if (!st) { st = { running: false, timer: null, active: null }; this.chats.set(chatId, st) }
    return st
  }

  schedule(chatId: string, minDelayMs = 0): void {
    if (this.stopping) return
    const st = this.chat(chatId)
    if (st.running) return
    if (st.timer) { clearTimeout(st.timer); st.timer = null }
    const pending = this.ledger.pendingFor(chatId)
    if (pending.length === 0) return
    const now = Date.now()
    let wait = minDelayMs
    const g = this.cfg.gw
    if (g.burstWindowMs > 0 && pending.every(p => p.kind === 'user')) {
      const first = pending[0]!.received_at
      const last = pending[pending.length - 1]!.received_at
      const untilQuiet = g.burstWindowMs - (now - last)
      const untilCap = g.burstMaxMs > 0 ? g.burstMaxMs - (now - first) : untilQuiet
      wait = Math.max(wait, Math.min(untilQuiet, untilCap))
    }
    if (wait > 0) {
      st.timer = setTimeout(() => { st.timer = null; this.schedule(chatId) }, wait)
      return
    }
    if (this.runningCount >= g.maxConcurrentTurns) { this.waiting.add(chatId); return }
    this.waiting.delete(chatId)
    st.running = true
    this.runningCount++
    let retryDelay = 0
    void this.runChat(chatId)
      .then(d => { retryDelay = d })
      .catch(e => { this.log.error('engine.run_chat_failed', { chat: chatId, err: safeError(e) }); retryDelay = 5_000 })
      .finally(() => {
        st.running = false
        this.runningCount--
        if (this.restartPending && this.runningCount === 0) void this.restartIdle()
        this.schedule(chatId, retryDelay)
        for (const c of [...this.waiting]) { if (this.runningCount >= g.maxConcurrentTurns) break; this.schedule(c) }
      })
  }

  /** 处理这个聊天积压的一批消息。返回值：下次再试前至少等多久（毫秒）。 */
  private async runChat(chatId: string): Promise<number> {
    let pending = this.ledger.pendingFor(chatId)
    while (pending.length && pending[0]!.kind === 'command') {
      await this.handleCommand(pending[0]!)
      // 正在停止：其余入站留在 pending（命令遇停止被放回队列时也靠这里跳出，不会反复取同一条）
      if (this.stopping) return 0
      pending = this.ledger.pendingFor(chatId)
    }
    // 下面每个 await 之后都看一眼：已交给停止收尾就直接退出，不拉起 dsh、不开轮，入站原样留在 pending
    if (this.handedToStopSettle) return 0
    const cut = pending.findIndex(p => p.kind === 'command')
    let raw = cut >= 0 ? pending.slice(0, cut) : pending
    // 导演点名排队太久才轮到（场已经散了）：不交给模型，标成已处理（约定 v1.2 5.12.3）；同批别的消息照常
    const now = Date.now()
    const expired = raw.filter(r => r.kind === 'synthetic' && safeMeta(r.meta)?.source === 'director' && now - r.received_at > this.cfg.gw.groupTurnTtlMs)
    if (expired.length) {
      this.ledger.settleInbound(expired.map(r => r.id), 'done', 'group turn expired')
      for (const r of expired) this.log.info('group.turn_expired', { chat: chatId, inbound: r.id, waited_ms: now - r.received_at })
      raw = raw.filter(r => !expired.includes(r))
    }
    if (raw.length === 0) return 0
    // 语音转写、图片下载：放在这里做（每个聊天自己排队），不卡收消息和别的聊天
    const batch = await this.media.prepare(raw)
    if (this.handedToStopSettle) return 0
    try {
      await this.ensureDsh()
    } catch (e) {
      // 正在停止不拉起 dsh：不算失败，入站留在 pending，下次启动再处理
      if (e instanceof EngineStopping) return 0
      return Math.max(1_000, this.dshNextTryAt - Date.now())
    }
    if (this.handedToStopSettle) return 0
    // 正在停止：不开新轮，入站留在 pending（停止前已开始的轮在 runBatch 里照常走完）
    if (this.stopping) return 0
    // 新建供应商后马上切过来再发消息：这一轮的供应商还不在运行中的 dsh 里，先补重启（方案 3.2 第 3 条）
    await this.restartForRouteIfNeeded(this.brain).catch(e => this.log.warn('dsh.restart_for_route_failed', { err: safeError(e) }))
    if (this.handedToStopSettle) return 0
    // 挂断后转来的电话记录（只在私聊）：不管这一轮由什么引起都带上。在判断换段之前取，好把它一起算进这一轮的大小
    const held = isGroupChat(chatId) ? [] : this.takeHeld(chatId)
    // 新消息（连同要带的电话记录）一进来就会超预算：先换段再处理
    if (!this.stopping) await this.maybeRoll(chatId, [...batch, ...held])
    if (this.handedToStopSettle) return 0
    if (this.stopping) return 0
    // 私聊回合先计划群近况（含附图），群图通道再跳过它认领过的行和已读过的图；
    // 两边的水位都只算好、不落盘，由 runBatch 在首次内容 prompt 成功后统一写。
    const recap = !isGroupChat(chatId) && batch.some(r => r.kind === 'user') ? this.planGroupRecap(chatId) : null
    const images = this.groupImages(chatId, { skipKeys: recap?.handledKeys, initialSeenReal: recap?.seenReals })
    const pendingMetas: PendingMeta[] = [
      ...(recap ? [recap.pendingMeta] : []),
      ...(images.pendingMeta ? [images.pendingMeta] : []),
    ]
    const since = Date.now()
    const delay = await this.runBatch(chatId, batch, images.blocks, recap, pendingMetas, held)
    // 这一轮已交给停止收尾（没正常结束）：轮后的登记也不做，直接退出
    if (this.handedToStopSettle) return 0
    // 这一轮说了"三点提醒你"却没登记：能换算时间的替它登记，下一轮告诉它；换算不了的下一轮提醒它自己登记
    // 承诺、被晾追问只在私聊里（群里谁说话由导演决定）
    if (!isGroupChat(chatId)) {
      const hints = this.commitments.afterTurn(chatId, since, batch.some(r => r.kind === 'synthetic' && (safeMeta(r.meta)?.source === 'commitment')))
      if (hints.length) this.ledger.setMeta(`hints:${chatId}`, JSON.stringify([...this.pendingHints(chatId), ...hints]))
      if (this.ledger.sentTextsSince(chatId, since).length > 0) this.hang.onOutbound(chatId)
    }
    // 这一轮之后用量到线了：趁这个聊天还占着，马上换段（下一条消息就不用等摘要了）
    // 正在停止：不再换段（换段要再跑一轮摘要、可能开新会话）；轮内正常结束时上面的承诺登记照常写，免得丢
    if (delay === 0 && !this.stopping && !this.handedToStopSettle) await this.maybeRoll(chatId, [])
    return delay
  }

  private async runBatch(chatId: string, batch: InboundRow[], sharedImages: Block[] = [], groupRecap: GroupRecapPlan | null = null, pendingMetas: PendingMeta[] = [], held: InboundRow[] = []): Promise<number> {
    const ids = batch.map(b => b.id)
    let seg: SegmentRow
    let seed: string | null
    try {
      ({ seg, seed } = await this.ensureSegment(chatId, ids))
    } catch (e) {
      if (e instanceof EngineStopping) return 0
      this.log.error('segment.prepare_failed', { chat: chatId, err: safeError(e) })
      if (e instanceof AcpExited || !this.dsh.running) return 1_000
      return 5_000
    }
    // 正在停止：不开新轮（下面还会消耗提示），入站仍在 pending
    if (this.stopping || this.handedToStopSettle) return 0
    const prevTs = this.ledger.previousUserTs(chatId, batch[0]!.id)
    // 新会话的第一轮：前情（如果有）后面加一句提醒，和新消息分成两个内容块（real-03 与真机验收里新会话第一轮偶尔不用 reply）
    const head = this.ledger.segmentTurnCount(seg.id) === 0 ? [seed ? `${seed}\n${NEW_SEGMENT_HINT}` : NEW_SEGMENT_HINT] : seed ? [seed] : []
    // 别的聊天里新记下的长期记忆：在这一轮前面提一句
    const news = this.ledger.memoriesFromOtherChats(chatId, seg.memory_seen)
    if (news.length) this.ledger.setMemorySeen(seg.id, news[news.length - 1]!.id)
    const hint = news.length ? [formatMemoryHint(news.map(n => n.text))] : []
    const commitHints = this.pendingHints(chatId)
    if (commitHints.length) this.ledger.setMeta(`hints:${chatId}`, '')
    const life = batch.some(r => r.kind === 'user') ? this.lifeLines(chatId, seg.id, this.ledger.segmentTurnCount(seg.id) === 0) : []
    // 跨聊天近况：私聊回合带群聊近况（私聊 → 群，已在 runChat 里计划好），群回合带与主人的私聊近况（群 → 私聊）。
    // 群消息在 poller 里只走 observe、不写 inbound，群回合由导演经 /v1/inject 以
    // kind='synthetic' + meta.source='director' 触发，所以两边门控要分开看。
    const directorTurn = batch.some(r => r.kind === 'synthetic' && safeMeta(r.meta)?.source === 'director')
    const dmRecapText = isGroupChat(chatId) ? (directorTurn ? this.dmRecap(chatId) : null) : null
    if (dmRecapText) life.push(dmRecapText)
    // 电话记录（runChat 里已取好）：模型看过之后才改 done，崩溃、提示没发出就留着下一轮再带
    const heldText = formatHeldContext(held, { timeZone: this.cfg.gw.timezone })
    // 对方发来的图片：附在消息后面（模型看不了图时，runPrompt 里换成一句说明）
    const images: Block[] = batch.flatMap(r => { const m = rowMedia(r); return m?.kind === 'photo' && m.path ? [{ image: m.path }] : [] })
    // 群近况的图文块放在 hints/life 之后、新消息之前：图必须紧跟自己那一行，不能全堆在最后；电话记录块在 hints/life 之后、群近况之前
    let blocks: Block[] = [...head, ...hint, ...(commitHints.length || life.length ? [[...commitHints, ...life].join('\n')] : []), ...(heldText ? [heldText] : []), ...(groupRecap?.blocks ?? []), formatMessages(batch, prevTs, { timeZone: this.cfg.gw.timezone }), ...images, ...sharedImages]
    const contentBlocks = blocks // 换段重试时用同样的内容（不带新段的补充说明）
    let kind: TurnKind = 'message'
    let attempt = 0
    let rootId: number | undefined
    let nudgedNoAction = false
    let recovered = false
    let metasCommitted = false
    let heldSettled = false
    const g = this.cfg.gw

    for (;;) {
      // 已交给停止收尾：不再开新轮（催促、重试也不开）；已是 in_turn 的入站由停止收尾放回队列。
      // 只看 handedToStopSettle：停止等待期内轮正常结束、按规则要开的催促轮照旧开，让入站在等待期内落定
      if (this.handedToStopSettle) return 0
      const turn = this.ledger.startTurn({ chatId, segmentId: seg.id, kind, inboundIds: ids, attempt, rootId })
      rootId ??= turn.id
      let outcome = await this.runPrompt(turn.id, rootId, seg, blocks)
      // 停止时到点没结束：这一轮由停止收尾落定，这里不再写任何结果
      if (this.handedToStopSettle) return 0
      // 电话记录：带着它的那次内容提示已经发进 dsh、会话还活着，就算模型看过了（dsh 先把用户消息记进历史，之后无论成败都留着），
      // 不管这一轮最后是成功、出错、被取消，还是靠补救提示收尾，都改 done，之后的轮不再重复带。
      // 不算看过、留着下一轮再带的：dsh 崩了或根本没在跑（会话作废，新会话的前情不含它）；上下文超长、历史思考被拒
      // 且马上要换段重发（下面换段后的那次重发带着同一个块，再按这条规则结算）。
      const rerolling = outcome.type === 'error' && (outcome.kind === 'context-overflow' || outcome.kind === 'thinking-history') && !recovered
      const { delivered, unsent } = this.ledger.chainOutcome(rootId)
      const silent = this.ledger.silentInChain(rootId)
      const done = delivered > 0 || silent
      // 一段都没送到、但有段因线路不通没发出：不是模型没回，催促和重试都没用（发不出去），交给恢复后的补发
      const linkLost = !done && unsent > 0
      // 停止期间回复被拦下、一段都没送达，这一轮正常结束、以空内容报错或被取消：下面放回队列并作废段
      // （会话作废，电话记录不算看过，留待下次）
      const haltRequeue = !done && !linkLost && this.replyHaltedRoots.has(rootId)
        && (outcome.type === 'ok' || outcome.type === 'cancelled' || (outcome.type === 'error' && outcome.kind === 'empty-response'))
      if (!heldSettled && held.length && blocks === contentBlocks && outcome.type !== 'crashed' && !rerolling && !haltRequeue) {
        heldSettled = true
        this.ledger.settleInbound(held.map(r => r.id), 'done', 'call context shown')
      }
      const LINK_LOST_NOTE = 'link down, awaiting resend'
      // 已有动作之后模型回了空内容：话早已送达（或她已决定不回），模型只是照运行规则"发完就结束"。这一轮按正常结束记，不算报错
      if (outcome.type === 'error' && outcome.kind === 'empty-response' && done) {
        this.log.info('turn.empty_response', { turn: turn.id, delivered, silent })
        outcome = { type: 'ok', stopReason: 'empty_response', used: outcome.used }
      }
      this.log.info('turn.end', {
        turn: turn.id, kind, attempt, outcome: outcome.type, delivered, silent,
        // 报错/崩溃时补上原因（err 必须过 safeError：原始错误里可能带令牌/地址）
        ...(outcome.type === 'error' ? { reason: outcome.kind, err: safeError(outcome.err) } : {}),
        ...(outcome.type === 'crashed' ? { err: safeError(outcome.err) } : {}),
        ...(unsent > 0 ? { link_lost: unsent } : {}),
      })

      // 停止期间回复被拦下、一段都没送达：模型回过，只是没发出去。入站放回队列（停用不算失败，不记尝试），
      // 段作废：被拦下的回复已进 dsh 历史，下次开新段、用账本补前情，免得模型以为已经回过（同停止收尾里 sent 轮的规则）
      if (haltRequeue) {
        this.replyHaltedRoots.delete(rootId)
        if (outcome.type === 'ok') this.ledger.finishTurn(turn.id, 'ok', { stopReason: outcome.stopReason, usedTokens: outcome.used })
        else if (outcome.type === 'cancelled') this.ledger.finishTurn(turn.id, 'cancelled', { stopReason: 'cancelled', usedTokens: outcome.used })
        else if (outcome.type === 'error') this.ledger.finishTurn(turn.id, 'error', { error: outcome.err, usedTokens: outcome.used })
        this.log.info('turn.reply_halted', { turn: turn.id, outcome: outcome.type })
        this.requeueForStop(chatId, seg, ids, { reason: 'reply halted by stop', commitHints, held, heldSettled })
        return 0
      }

      if (outcome.type === 'ok') {
        this.lastTurnErrored.delete(chatId)
        // 两阶段水位：首次内容 prompt 成功后落盘。nudge/补救提示成功不算（那些轮没发近况和群图）
        if (!metasCommitted && blocks === contentBlocks) {
          metasCommitted = true
          this.commitPendingMetas(chatId, pendingMetas)
        }
        this.ledger.finishTurn(turn.id, 'ok', { stopReason: outcome.stopReason, usedTokens: outcome.used })
        if (done) { this.ledger.settleInbound(ids, 'done'); return 0 }
        if (linkLost) { this.ledger.settleInbound(ids, 'done', LINK_LOST_NOTE); return 0 }
        if (!nudgedNoAction) { nudgedNoAction = true; kind = 'nudge'; blocks = [NUDGE_NO_ACTION]; continue }
        this.log.warn('turn.no_reply', { turn: turn.id })
        this.ledger.settleInbound(ids, 'done', 'model neither replied nor chose silence')
        return 0
      }
      if (outcome.type === 'crashed') {
        this.ledger.finishTurn(turn.id, 'crashed', { error: outcome.err })
        this.abandonSegment(seg, 'crash')
        this.loaded.delete(seg.session_id ?? '')
        if (done) { this.ledger.settleInbound(ids, 'done', 'replied before crash'); return 0 }
        if (linkLost) { this.ledger.settleInbound(ids, 'done', LINK_LOST_NOTE); return 0 }
        // 正在停止（Ctrl+C / launchd 停止时 dsh 与网关同时收到信号，dsh 先退出）：停用不算失败，
        // 入站放回队列、不计次数、不判 dead、不通知主人，下次启动再处理
        if (this.stopping) {
          this.log.info('turn.crashed_during_stop', { turn: turn.id })
          this.ledger.requeueInbound(ids, { countAttempt: false })
          return 0
        }
        const dead: number[] = []
        for (const id of ids) {
          const row = this.ledger.inbound(id)!
          if (row.attempts + 1 > g.maxTurnRetries + 1) dead.push(id)
        }
        if (dead.length) {
          this.ledger.settleInbound(dead, 'dead', 'dsh crashed repeatedly')
          void this.notifyOwner('dead', `有 ${dead.length} 条消息处理时模型进程反复崩溃，已放弃。详情见网关日志。`)
        }
        this.ledger.requeueInbound(ids.filter(id => !dead.includes(id)))
        return 1_000
      }
      if (outcome.type === 'cancelled') {
        this.ledger.finishTurn(turn.id, 'cancelled', { stopReason: 'cancelled', usedTokens: outcome.used })
        if (done) { this.ledger.settleInbound(ids, 'done', 'replied before cancel'); return 0 }
        if (linkLost) { this.ledger.settleInbound(ids, 'done', LINK_LOST_NOTE); return 0 }
      } else {
        this.lastTurnErrored.add(chatId)
        this.ledger.finishTurn(turn.id, 'error', { error: outcome.err, usedTokens: outcome.used })
        if (done) {
          // 空内容报错在上面已经转成正常结束，走到这里的是别的报错。记一条：dsh 改了空内容的句子、网关认不出来时，从这里看得出来
          this.log.warn('turn.error_after_action', { turn: turn.id, delivered, silent, reason: outcome.kind, err: safeError(outcome.err) })
          this.ledger.settleInbound(ids, 'done', 'replied before error')
          return 0
        }
        // 致命错误（密钥、额度）照旧走下面，要通知主人
        if (linkLost && outcome.kind !== 'fatal') { this.ledger.settleInbound(ids, 'done', LINK_LOST_NOTE); return 0 }
        // 上下文超长 / 历史思考被拒（方案 3.2 第 10、11 条）：立即换段（账本流水写摘要）并重试一次
        const reason: RollReason | null = outcome.kind === 'context-overflow' || outcome.kind === 'thinking-history' ? outcome.kind : null
        if (reason && !recovered) {
          recovered = true
          if (reason === 'thinking-history') this.log.info('segment.thinking_history_rejected', { chat: chatId, segment: seg.id })
          if (reason === 'context-overflow') void this.notifyOverflow()
          try {
            await this.rollSegment(chatId, seg, reason, undefined, { skipInSession: true })
          } catch (e) {
            if (e instanceof AcpExited) return 1_000
            if (e instanceof EngineStopping) return 0
            this.log.error('segment.roll_failed', { chat: chatId, segment: seg.id, err: safeError(e) })
            this.ledger.closeSegment(seg.id, 'closed', `${reason} (summary failed)`)
            if (seg.session_id) this.loaded.delete(seg.session_id)
          }
          try {
            seg = await this.openSegment(chatId, null)
          } catch (e) {
            // 正在停止：入站还是 in_turn，由停止收尾放回队列（不计次数）
            if (e instanceof EngineStopping) return 0
            this.log.error('segment.prepare_failed', { chat: chatId, err: safeError(e) })
            return 1_000
          }
          kind = 'message'
          blocks = contentBlocks
          continue
        }
        if (outcome.kind === 'fatal') {
          this.ledger.settleInbound(ids, 'dead', outcome.err.slice(0, 200))
          void this.notifyOwner('fatal', `模型那边拒绝了请求（${outcome.err.slice(0, 160)}），可能是密钥、余额或模型名的问题。${ids.length} 条消息没处理。`)
          return 0
        }
      }
      // 正在停止时以出错/取消结束、次数已到上限：停用不算失败（与崩溃分支一致），
      // 入站放回队列、不计次数、不判 dead、不通知主人，下次启动再处理；段作废，同上面回复被拦下的放回
      if (attempt >= g.maxTurnRetries && this.stopping) {
        this.log.info('turn.failed_during_stop', { turn: turn.id, outcome: outcome.type })
        this.requeueForStop(chatId, seg, ids, { reason: 'turn failed during stop', commitHints, held, heldSettled })
        return 0
      }
      if (attempt >= g.maxTurnRetries) {
        this.ledger.settleInbound(ids, 'dead', 'retries exhausted')
        void this.notifyOwner('dead', `有 ${ids.length} 条消息重试 ${attempt} 次后仍然失败，已放弃（${outcome.type !== 'error' ? '一直卡住' : outcome.kind === 'empty-response' ? '模型回了空内容' : outcome.err.slice(0, 120)}）。`)
        return 0
      }
      const wait = g.retryBackoffMs[Math.min(attempt, g.retryBackoffMs.length - 1)] ?? 0
      if (wait > 0) await sleep(wait)
      // 停止时到点还在等重试：入站由停止收尾放回队列
      if (this.handedToStopSettle) return 0
      if (!this.dsh.running) {
        // 等待期间进程没了：这一段作废，消息放回队列，下一轮开新段补前情
        this.abandonSegment(seg, 'dsh gone during retry wait')
        // 正在停止时 dsh 退出是停用，不算一次尝试
        this.ledger.requeueInbound(ids, { countAttempt: !this.stopping })
        return this.stopping ? 0 : 1_000
      }
      attempt++
      kind = 'retry'
      blocks = [NUDGE_RETRY]
    }
  }

  /** 发一轮 prompt 并盯着它：卡住就取消，取消不掉就重启 dsh。 */
  private async runPrompt(turnId: number, rootId: number, seg: SegmentRow, blocks: Block[], mode: ActiveTurn['mode'] = 'chat'): Promise<Outcome> {
    const conn = this.dsh.conn
    const sessionId = seg.session_id!
    if (!conn) return { type: 'crashed', err: 'dsh not running' }
    const st = this.chat(seg.chat_id)
    const at: ActiveTurn = {
      turnId, rootId, chatId: seg.chat_id, segmentId: seg.id, sessionId,
      startedAt: Date.now(), lastProgressAt: Date.now(), toolsInFlight: 0, replyCalls: 0, delivered: 0, silent: false, cancelledAt: null,
      mode, textOut: '',
    }
    st.active = at
    let used: number | null = null
    let size: number | null = null
    conn.onSession(sessionId, (u: SessionUpdate) => {
      at.lastProgressAt = Date.now()
      if (u.update.sessionUpdate === 'agent_message_chunk' && u.update.content?.type === 'text') at.textOut += String(u.update.content.text ?? '')
      if (u.update.sessionUpdate === 'usage_update') {
        if (typeof u.update.used === 'number') used = u.update.used
        if (typeof u.update.size === 'number') size = u.update.size
      }
    })
    const g = this.cfg.gw
    // 写摘要的那一轮不显示"正在输入"
    const typing = mode === 'chat' ? setInterval(() => { void this.api.sendChatAction(seg.chat_id).catch(() => {}) }, 4_500) : undefined
    if (mode === 'chat') void this.api.sendChatAction(seg.chat_id).catch(() => {})
    const cancelGrace = Math.max(1_000, Math.min(15_000, g.stallCancelMs / 2))
    const watchdog = setInterval(() => {
      const now = Date.now()
      if (at.toolsInFlight > 0) return
      if (at.cancelledAt === null && now - at.lastProgressAt > g.stallCancelMs) {
        at.cancelledAt = now
        this.log.warn('turn.stalled_cancel', { turn: turnId, idle_ms: now - at.lastProgressAt, chars_out: at.textOut.length })
        conn.notify('session/cancel', { sessionId })
      } else if (at.cancelledAt !== null && now - at.cancelledAt > cancelGrace) {
        at.cancelledAt = Number.POSITIVE_INFINITY
        this.log.error('turn.cancel_ignored_restart_dsh', { turn: turnId })
        void this.dsh.stop(2_000)
      }
    }, Math.max(50, Math.min(1_000, g.stallCancelMs / 4)))

    // reply 先回了"在发了"、后台还在发：等它们有了结果再收尾，最多 5 分钟（到点仍在发的，发送记录里是"还在发"，按已有动作算）
    const settleSends = async (): Promise<void> => {
      const deadline = Date.now() + 5 * 60_000
      while (at.toolsInFlight > 0 && Date.now() < deadline) await sleep(200)
    }

    this.ledger.markTurnSent(turnId)
    if (seg.needs_seed) { this.ledger.segmentSeeded(seg.id); seg.needs_seed = 0 }
    try {
      const bk = this.keyOf(this.brain)
      const hasImages = blocks.some(b => typeof b !== 'string')
      // 每轮都先问 tracker（不能和 hasImages 短路相与）：纯文本回合也要让它观测到模型标识变化并清空旧判断
      const imageAllowed = this.imageSupport.shouldAttachImages(bk)
      const attachImages = hasImages && imageAllowed
      let res: { stopReason?: string }
      try {
        res = await conn.request<{ stopReason?: string }>('session/prompt', { sessionId, prompt: promptItems(blocks, !attachImages) }, 0)
        if (attachImages) this.imageSupport.onImageSuccess(bk)
      } catch (e) {
        // 带图回合被 dsh 整条拒收（没进历史）：让 tracker 判定，本轮去图重发或按普通错误抛出
        if (!(e instanceof AcpError) || !hasImages) throw e
        const verdict = this.imageSupport.onImageFailure(bk, e.message)
        if (!verdict.unsupported) throw e
        res = await conn.request<{ stopReason?: string }>('session/prompt', { sessionId, prompt: promptItems(blocks, true) }, 0)
      }
      // 不等的话这一轮会被当成"没回"去提醒，又发一遍
      await settleSends()
      if (at.cancelledAt !== null || res?.stopReason === 'cancelled') return { type: 'cancelled', used }
      return { type: 'ok', stopReason: String(res?.stopReason ?? ''), used, text: at.textOut }
    } catch (e) {
      if (e instanceof AcpExited || !this.dsh.running) return { type: 'crashed', err: safeError(e) }
      if (at.cancelledAt !== null) return { type: 'cancelled', used }
      // 报错可能比发送先到。不等的话，还在发的段先被算成"已有动作"直接结案，最后它没发出去，对方就什么都收不到。
      // 调用方（runChat）还没返回，这个聊天仍占着，等的这段时间不会开新的一轮
      await settleSends()
      const err = e instanceof AcpError ? `${e.code} ${e.message}` : safeError(e)
      return { type: 'error', err, kind: classifyTurnError(err), used }
    } finally {
      clearInterval(typing)
      clearInterval(watchdog)
      conn.onSession(sessionId, null)
      st.active = null
      if (used !== null || size !== null) this.ledger.segmentUsage(seg.id, used, size)
    }
  }

  // ─── 段（= dsh 会话） ───

  private async ensureSegment(chatId: string, batchIds: number[]): Promise<{ seg: SegmentRow; seed: string | null }> {
    const conn = this.dsh.conn
    if (!conn) throw new AcpExited('session/new')
    const gen = this.dsh.generation
    let seg = this.ledger.activeSegment(chatId)
    if (seg?.session_id && this.loaded.get(seg.session_id) !== gen) {
      try {
        const r = await conn.request<{ configOptions?: any[] }>('session/resume', { sessionId: seg.session_id, cwd: this.cfg.workDir, mcpServers: this.mcp.serverSpec(seg.id, seg.mcp_token) }, 60_000)
        this.noteOptions(r?.configOptions)
        this.loaded.set(seg.session_id, gen)
        this.log.info('segment.resumed', { chat: chatId, segment: seg.id })
      } catch (e) {
        if (e instanceof AcpExited) throw e
        this.log.warn('segment.resume_failed', { chat: chatId, segment: seg.id, err: safeError(e) })
        this.abandonSegment(seg, 'resume failed')
        seg = null
      }
    }
    // 人设、运行规则或 dsh 版本变了：旧会话不再接着用，写一份交接摘要后换新会话。
    // 接着用的话，dsh 会把新的系统提示词整份追加进历史，新旧两份都在，以后每轮都要多付一份的钱。
    if (seg?.session_id && seg.prompt_key !== this.promptKey) {
      this.log.info('segment.prompt_changed', { chat: chatId, segment: seg.id })
      if (this.ledger.segmentTurnsOfKind(seg.id, 'message') === 0) {
        this.ledger.closeSegment(seg.id, 'closed', 'prompt-changed')
        this.loaded.delete(seg.session_id)
        void conn.request('session/close', { sessionId: seg.session_id }, 15_000).catch(() => {})
      } else {
        try {
          await this.rollSegment(chatId, seg, 'prompt-changed')
        } catch (e) {
          if (e instanceof AcpExited || e instanceof EngineStopping) throw e
          this.log.error('segment.roll_failed', { chat: chatId, segment: seg.id, err: safeError(e) })
          this.ledger.closeSegment(seg.id, 'closed', 'prompt-changed (summary failed)')
          this.loaded.delete(seg.session_id)
        }
      }
      seg = this.ledger.activeSegment(chatId)
    }
    // 换到另一家（或自建供应商改了格式/主机，身份 = 名字+epoch）：先让旧模型在旧会话里写交接摘要，再开新会话
    // （方案 3.2 第 6 条、Q6；BRIEF F5-3）。判断与入口无关，所有入口最终只改 this.brain，下一轮必经这里。
    const from = seg?.model ? identityOf(seg.model) : ''
    const to = this.identity(this.brain)
    if (seg?.session_id && from && from !== to && this.ledger.segmentTurnsOfKind(seg.id, 'message') > 0) {
      this.log.info('segment.provider_changed', { chat: chatId, segment: seg.id, from, to })
      try {
        await this.rollSegment(chatId, seg, 'provider-changed', undefined, {
          inSessionMs: this.cfg.gw.providerSwitchSummaryMs,
          skipInSession: this.lastTurnErrored.has(chatId) || !this.identityStillExists(from),
        })
      } catch (e) {
        if (e instanceof AcpExited || e instanceof EngineStopping) throw e
        this.log.error('segment.roll_failed', { chat: chatId, segment: seg.id, err: safeError(e) })
        this.ledger.closeSegment(seg.id, 'closed', 'provider-changed (summary failed)')
        if (seg.session_id) this.loaded.delete(seg.session_id)
      }
      seg = this.ledger.activeSegment(chatId)
    }
    if (!seg || !seg.session_id) seg = await this.openSegment(chatId, seg)
    if (seg.model !== this.keyOf(this.brain)) await this.applyBrain(seg)
    let seed: string | null = null
    if (seg.needs_seed) {
      const clearAt = Number(this.ledger.getMeta(`clear_at:${chatId}`) ?? 0)
      const recentCap = this.seedRecentChars(chatId)
      const entries = this.ledger.recentTranscript(chatId, { maxChars: recentCap, sinceMs: clearAt, excludeInboundIds: batchIds })
      const intr = this.ledger.interruptedReply(chatId)
      const mem = this.memory.readForSeed(this.cfg.gw.memoryMaxChars)
      const summary = this.ledger.latestSummary(chatId)
      seed = formatSeedParts({ memory: mem.text, summary: summary?.summary ?? null, entries, interrupted: intr }, { timeZone: this.cfg.gw.timezone })
      this.log.info('segment.seed', {
        chat: chatId, segment: seg.id, entries: entries.length, recent_cap: recentCap, interrupted: intr !== null,
        memory_chars: mem.text.length, memory_truncated: mem.truncated, summary_from_segment: summary?.segmentId ?? null, chars: seed?.length ?? 0,
      })
    }
    return { seg: this.ledger.segment(seg.id)!, seed }
  }

  /** 开一个新会话（没有段就建段；上一段是作废的先用账本补摘要）。ensureSegment 与超长重试共用 */
  private async openSegment(chatId: string, existing?: SegmentRow | null): Promise<SegmentRow> {
    const conn = this.dsh.conn
    if (!conn) throw new AcpExited('session/new')
    const gen = this.dsh.generation
    let seg = existing
    if (!seg) await this.summarizeAbandoned(chatId)
    if (!seg) seg = this.ledger.activeSegment(chatId)
    if (!seg) seg = this.ledger.createSegment(chatId, randomToken(), true)
    const s = await conn.request<{ sessionId: string; configOptions?: any[] }>('session/new', { cwd: this.cfg.workDir, mcpServers: this.mcp.serverSpec(seg.id, seg.mcp_token) }, 60_000)
    this.ledger.setSegmentSession(seg.id, s.sessionId, '', this.promptKey)
    this.noteOptions(s.configOptions)
    this.loaded.set(s.sessionId, gen)
    this.log.info('segment.created', { chat: chatId, segment: seg.id, needs_seed: seg.needs_seed === 1 })
    return this.ledger.segment(seg.id)!
  }

  /**
   * 新段开头带多少字原话：配置的上限；预算小的时候再收紧到预算的一成。
   * 不收紧的话，预算 3 万时一整段的原话都会原样带进新会话，摘要等于白写，新会话一开头就占掉一大半预算（M2 真机报告问题 4）。
   */
  private seedRecentChars(chatId: string): number {
    const prev = this.ledger.lastClosedSegment(chatId)
    const budget = prev ? this.budgetFor(prev) : this.brain.maxInputTokens ?? null
    const n = this.cfg.gw.seedRecentChars
    return budget ? Math.min(n, Math.floor(budget * SEED_RECENT_RATIO)) : n
  }

  /** 给一个会话设模型和思考强度。返回是否成功。 */
  private async setSessionBrain(sessionId: string): Promise<void> {
    const conn = this.dsh.conn
    if (!conn) throw new AcpExited('session/set_config_option')
    const b = this.brain
    const r = await conn.request<{ configOptions?: any[] }>('session/set_config_option', { sessionId, configId: 'model', value: modelValue(b) }, 30_000)
    this.noteOptions(r?.configOptions)
    if (b.reasoningEffort) {
      const opt = (r?.configOptions ?? []).find((o: any) => o?.id === 'reasoning_effort')
      // 只有 dsh 报出的选项里有这个档位才设，否则会被 -32602 拒（S9）；不支持就跳过，不通知主人、不报错
      const values: string[] = Array.isArray(opt?.options) ? opt.options.map((x: any) => String(x?.value ?? '')).filter((v: string) => v !== '') : []
      if (!opt) this.log.info('brain.effort_unsupported', { model: b.model, effort: b.reasoningEffort })
      else if (!values.includes(b.reasoningEffort)) this.log.info('brain.effort_unsupported', { model: b.model, effort: b.reasoningEffort })
      else await conn.request('session/set_config_option', { sessionId, configId: 'reasoning_effort', value: b.reasoningEffort }, 30_000)
    }
  }

  /** 按配置给段设模型和思考强度。失败不挡聊天，记一条错误并通知主人。 */
  private async applyBrain(seg: SegmentRow): Promise<void> {
    if (!seg.session_id) return
    const b = this.brain
    try {
      await this.setSessionBrain(seg.session_id)
      this.ledger.setSegmentModel(seg.id, this.keyOf(b))
      this.log.info('brain.applied', { segment: seg.id, provider: b.provider, model: b.model, effort: b.reasoningEffort ?? null })
    } catch (e) {
      if (e instanceof AcpExited) throw e
      this.log.error('brain.apply_failed', { segment: seg.id, err: safeError(e) })
      void this.notifyOwner('brain', `换模型没成功（${b.provider} / ${b.model}）：${safeError(e).slice(0, 120)}。先继续用原来的模型。`)
      this.ledger.setSegmentModel(seg.id, this.keyOf(b)) // 不在每轮反复重试
    }
  }

  // ─── 换段 ───

  /** 这一段的预算：配置了硬上限就用它（不超过窗口的比例），否则用 dsh 回报的窗口 × 比例。都不知道就不换段。 */
  budgetFor(seg: SegmentRow): number | null {
    const byWindow = seg.window ? Math.floor(seg.window * this.cfg.gw.rollRatio) : null
    const cap = this.brain.maxInputTokens ?? null
    if (cap !== null && byWindow !== null) return Math.min(cap, byWindow)
    return cap ?? byWindow
  }

  /** 用量到线（或者新消息一进来就会超）就换段。incoming 是马上要送进去的新消息。 */
  private async maybeRoll(chatId: string, incoming: InboundRow[]): Promise<void> {
    const seg = this.ledger.activeSegment(chatId)
    if (!seg?.session_id || !seg.used_tokens) return
    const budget = this.budgetFor(seg)
    if (budget === null) return
    // 一段里至少聊过两轮才换：否则预算比"新段开头"本身还小时，会每一轮都换段、每一轮都写摘要
    if (this.ledger.segmentTurnsOfKind(seg.id, 'message') < 2) {
      if (seg.used_tokens >= budget) this.log.warn('segment.budget_too_small', { chat: chatId, segment: seg.id, used: seg.used_tokens, budget })
      return
    }
    // 估新消息的大小：按字数算（中文一个字大约一个 token 以内，英文更少），宁可估多
    const est = incoming.reduce((n, r) => n + r.text.length + 40, 0)
    if (seg.used_tokens + est < budget) return
    try {
      await this.rollSegment(chatId, seg, incoming.length ? 'pre-budget' : 'budget')
    } catch (e) {
      // 正在停止、没拉起 dsh：不关段、不丢摘要，下次启动再换
      if (e instanceof EngineStopping) return
      // 写摘要出了意外也要换段，不然会一直超预算
      this.log.error('segment.roll_failed', { chat: chatId, segment: seg.id, err: safeError(e) })
      this.ledger.closeSegment(seg.id, 'closed', 'budget (summary failed)')
      if (seg.session_id) this.loaded.delete(seg.session_id)
    }
  }

  /**
   * 换段：先在旧会话里写交接摘要（这一轮工具全锁），写不成就用账本流水单独写一份；
   * 摘要不像样或为空就不存（新段开头沿用上一份）。然后关掉旧会话，下一轮开新会话。
   */
  async rollSegment(chatId: string, seg: SegmentRow, reason: string, focus?: string, o?: { inSessionMs?: number; skipInSession?: boolean }): Promise<{ how: 'in-session' | 'ledger' | 'none' | 'crashed'; chars: number; summary: string | null }> {
    this.log.info('segment.roll_start', { chat: chatId, segment: seg.id, reason, used: seg.used_tokens, budget: this.budgetFor(seg) })
    const got: { summary: string | null; how: 'in-session' | 'ledger' | 'none' } = { summary: null, how: 'none' }
    let crashed = false
    const acquire = async (): Promise<void> => {
      // 网关重启后旧会话还没载入：先续接上，摘要照样在旧会话里写（命中缓存）
      if (!o?.skipInSession && seg.session_id && this.dsh.running && this.loaded.get(seg.session_id) !== this.dsh.generation) await this.resumeForSummary(seg)
      if (!o?.skipInSession && seg.session_id && this.dsh.running && this.loaded.get(seg.session_id) === this.dsh.generation) {
        const r = await this.summarizeInSession(chatId, seg, focus)
        if (r === 'crashed') { crashed = true; return } // 段已作废，下一轮开新段时用账本补写摘要
        if (r) { got.summary = r; got.how = 'in-session'; return }
      }
      got.summary = await this.summarizeFromLedger(chatId, seg, focus).catch(e => {
        // 正在停止、没拉起 dsh：往外抛，不关段（摘要留到下次启动再写）
        if (e instanceof EngineStopping) throw e
        this.log.warn('summary.ledger_failed', { err: safeError(e) }); return null
      })
      if (got.summary) got.how = 'ledger'
    }
    // 写摘要最多等 inSessionMs（跨供应商换段用 provider_switch_summary_ms）：超时就不等了，直接用账本流水开新会话
    try {
      if (o?.inSessionMs && o.inSessionMs > 0) {
        const p = acquire()
        // 超时后才失败（例如正在停止抛 EngineStopping）：已没有人等它，接住免得成为未处理拒绝
        p.catch(() => {})
        const res = await Promise.race([p.then(() => 'done' as const), sleep(o.inSessionMs).then(() => 'timeout' as const)])
        if (res === 'timeout') this.log.warn('segment.summary_timeout', { chat: chatId, segment: seg.id, reason, limit_ms: o.inSessionMs })
      } else {
        await acquire()
      }
    } catch (e) {
      // 正在停止：段不关、水位不清（下次启动再换段）；别的失败调用方会关段，水位照旧清
      if (!(e instanceof EngineStopping)) await this.resetCrossChatWatermarks(chatId)
      throw e
    }
    // 换段 = 丢掉上下文：四个跨聊天水位一起清，下一条消息重新注入群近况/群图/私聊近况
    await this.resetCrossChatWatermarks(chatId)
    if (crashed) return { how: 'crashed', chars: 0, summary: null }
    if (got.summary) this.ledger.setSegmentSummary(seg.id, got.summary)
    this.ledger.closeSegment(seg.id, 'closed', reason)
    if (seg.session_id) {
      this.loaded.delete(seg.session_id)
      void this.dsh.conn?.request('session/close', { sessionId: seg.session_id }, 15_000).catch(() => {})
    }
    const chars = got.summary?.length ?? 0
    this.ledger.event(chatId, 'segment_rolled', { segment: seg.id, reason, summary: got.how, summary_chars: chars, used: seg.used_tokens })
    this.log.info('segment.rolled', { chat: chatId, segment: seg.id, reason, summary: got.how, summary_chars: chars })
    return { how: got.how, chars, summary: got.summary }
  }

  private async resumeForSummary(seg: SegmentRow): Promise<void> {
    const conn = this.dsh.conn
    if (!conn || !seg.session_id) return
    try {
      await conn.request('session/resume', { sessionId: seg.session_id, cwd: this.cfg.workDir, mcpServers: this.mcp.serverSpec(seg.id, seg.mcp_token) }, 60_000)
      this.loaded.set(seg.session_id, this.dsh.generation)
    } catch (e) {
      this.log.warn('summary.resume_failed', { segment: seg.id, err: safeError(e) })
    }
  }

  /** 在旧会话里写摘要。返回摘要；不像样返回 null；dsh 中途死了返回 'crashed'。 */
  private async summarizeInSession(chatId: string, seg: SegmentRow, focus?: string): Promise<string | null | 'crashed'> {
    const turn = this.ledger.startTurn({ chatId, segmentId: seg.id, kind: 'summary', inboundIds: [], attempt: 0 })
    const outcome = await this.runPrompt(turn.id, turn.id, seg, [summaryPrompt(focus)], 'summary')
    // 停止时到点没结束：这一轮由停止收尾落定（段作废），这里不再写结果
    if (this.handedToStopSettle) return 'crashed'
    if (outcome.type === 'crashed') {
      this.ledger.finishTurn(turn.id, 'crashed', { error: outcome.err })
      this.ledger.closeSegment(seg.id, 'abandoned', 'crash during summary')
      if (seg.session_id) this.loaded.delete(seg.session_id)
      return 'crashed'
    }
    if (outcome.type !== 'ok') {
      this.ledger.finishTurn(turn.id, outcome.type === 'cancelled' ? 'cancelled' : 'error', { error: outcome.type === 'error' ? outcome.err : undefined, usedTokens: outcome.used })
      this.log.warn('summary.in_session_failed', { segment: seg.id, outcome: outcome.type })
      return null
    }
    this.ledger.finishTurn(turn.id, 'ok', { stopReason: outcome.stopReason, usedTokens: outcome.used })
    const s = cleanSummary(outcome.text)
    if (!s) this.log.warn('summary.rejected', { segment: seg.id, chars: outcome.text?.length ?? 0 })
    return s
  }

  /** 旧会话用不了：把这一段的账本流水（加上更早的摘要）交给一个不带工具的临时会话写摘要。 */
  private async summarizeFromLedger(chatId: string, seg: SegmentRow, focus?: string): Promise<string | null> {
    let entries = this.ledger.segmentTranscript(seg.id)
    if (entries.length === 0) return null
    // 太长就只取后面的部分
    let total = entries.reduce((n, e) => n + e.text.length, 0)
    while (total > this.cfg.gw.summarySourceMaxChars && entries.length > 1) { total -= entries[0]!.text.length; entries = entries.slice(1) }
    const prev = this.ledger.latestSummary(chatId)
    const prompt = formatLedgerSummaryPrompt(prev?.summary ?? null, entries, { timeZone: this.cfg.gw.timezone }, focus)
    const text = await this.oneShot(prompt)
    const s = cleanSummary(text)
    this.ledger.event(chatId, 'summary_from_ledger', { segment: seg.id, entries: entries.length, ok: s !== null })
    if (!s) this.log.warn('summary.rejected', { segment: seg.id, chars: text.length, from: 'ledger' })
    return s
  }

  /** 新开段之前：上一段是作废的（崩溃、续接失败）且没有摘要，就用账本补写一份。每段只试一次。 */
  private async summarizeAbandoned(chatId: string): Promise<void> {
    const prev = this.ledger.lastClosedSegment(chatId)
    if (!prev || prev.state !== 'abandoned' || prev.summary) return
    const key = `ledger_summary_tried:${prev.id}`
    if (this.ledger.getMeta(key)) return
    this.ledger.setMeta(key, '1')
    try {
      const s = await this.summarizeFromLedger(chatId, prev)
      if (s) this.ledger.setSegmentSummary(prev.id, s)
    } catch (e) {
      // 正在停止、没拉起 dsh：根本没试，撤掉"已试过"，下次启动再补
      if (e instanceof EngineStopping) { this.ledger.deleteMeta(key); throw e }
      if (e instanceof AcpExited) throw e
      this.log.warn('summary.ledger_failed', { segment: prev.id, err: safeError(e) })
    }
  }

  /** 在一个不挂任何工具的临时会话里跑一次请求，返回模型直接输出的文字，用完就关。 */
  private async oneShot(prompt: string): Promise<string> {
    await this.ensureDsh()
    const conn = this.dsh.conn
    if (!conn) throw new AcpExited('session/new')
    const s = await conn.request<{ sessionId: string }>('session/new', { cwd: this.cfg.workDir, mcpServers: [] }, 60_000)
    let text = ''
    conn.onSession(s.sessionId, u => {
      if (u.update.sessionUpdate === 'agent_message_chunk' && u.update.content?.type === 'text') text += String(u.update.content.text ?? '')
    })
    try {
      await this.setSessionBrain(s.sessionId).catch(e => { if (e instanceof AcpExited) throw e })
      await conn.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: prompt }] }, this.cfg.gw.summaryTimeoutMs)
      return text
    } finally {
      conn.onSession(s.sessionId, null)
      void conn.request('session/close', { sessionId: s.sessionId }, 15_000).catch(() => {})
    }
  }

  // ─── 命令 ───

  isOwner(senderId: string | null): boolean {
    return senderId !== null && this.cfg.gw.owners.includes(senderId)
  }

  private async handleCommand(row: InboundRow): Promise<void> {
    const cmd = parseCommand(row.text)
    const targetOk = !cmd?.target || (this.botUsername !== '' && cmd.target.toLowerCase() === this.botUsername.toLowerCase())
    if (!cmd || !OWNER_COMMANDS.has(cmd.name)) { this.ledger.settleInbound([row.id], 'dropped', 'command ignored'); return }
    if (!targetOk) { this.ledger.settleInbound([row.id], 'dropped', 'command addressed to another bot'); this.log.info('command.wrong_target', { chat: row.chat_id }); return }
    if (!this.isOwner(row.sender_id)) { this.ledger.settleInbound([row.id], 'dropped', 'not owner'); this.log.warn('command.not_owner', { chat: row.chat_id }); return }
    let text: string | null
    try {
      switch (cmd.name) {
        case 'clear': text = await this.cmdClear(row.chat_id); break
        case 'compact': text = await this.cmdCompact(row.chat_id, cmd.args); break
        case 'summary': text = summaryReply(this.ledger.lastSummarySegment(row.chat_id), this.cfg.gw.timezone); break
        case 'model': text = await this.cmdModel(row.chat_id, cmd.args); break
        case 'models': text = await this.cmdModel(row.chat_id, 'list'); break
        case 'provider': case 'providers': text = await this.cmdProvider(row.chat_id, cmd.args); break
        default: text = HELP_TEXT
      }
    } catch (e) {
      // 正在停止、没拉起 dsh：命令没做，放回队列（不计次数），下次启动再做
      if (e instanceof EngineStopping) { this.ledger.requeueInbound([row.id], { countAttempt: false }); this.log.info('command.deferred_by_stop', { chat: row.chat_id, name: cmd.name }); return }
      this.log.warn('command.failed', { name: cmd.name, err: safeError(e) })
      text = `【系统】/${cmd.name} 没做成：${safeError(e).slice(0, 120)}`
    }
    this.ledger.settleInbound([row.id], 'done', cmd.name)
    this.log.info('command.done', { chat: row.chat_id, name: cmd.name })
    // text 为 null：这个命令自己异步回复（/provider refresh 要立刻让出命令队列，好让「同一家正在刷新」能被接住）
    // /summary、附了摘要的 /compact：那句话与摘要原文放在同一条里（不按空行拆段），超过 Telegram 单条上限才按段拆成几条依次发，不截断
    const keepParagraphs = cmd.name === 'compact' || cmd.name === 'summary'
    if (text !== null) for (const part of splitReply(text)) await this.sender.send({ chatId: row.chat_id, turnId: null, callSeq: 0, text: part, kind: 'system', keepParagraphs }).catch(() => {})
  }

  /** 清空 = 这一段收尾写一份摘要（写不出来或为空就沿用上一份，不覆盖）+ 下一条消息开新段、不再带清空前的原话 */
  private async cmdClear(chatId: string): Promise<string> {
    // /clear 走 closeSegment（没有活动段时也不经过 rollSegment），这里单独清一次水位；
    // 群聊里 /clear@bot 的 chatId 是群 id，四个键一起清正好覆盖群侧的 group_images 和 dm_recap
    await this.resetCrossChatWatermarks(chatId)
    // 清空也清掉这个聊天里还挂着的电话记录：否则下一条消息会把清空前的通话内容带进新会话。只按本 chatId 查，
    // 群聊里的 /clear@bot 不会动私聊里挂着的记录
    const held = this.ledger.heldFor(chatId)
    if (held.length) {
      this.ledger.settleInbound(held.map(r => r.id), 'dropped', 'cleared')
      this.log.info('call.context_cleared', { chat: chatId, dropped: held.length })
    }
    const seg = this.ledger.activeSegment(chatId)
    if (seg) {
      try {
        await this.ensureDsh().catch(() => {})
        await this.rollSegment(chatId, seg, 'clear')
      } catch (e) {
        if (e instanceof EngineStopping) throw e
        this.log.warn('command.clear_summary_failed', { err: safeError(e) })
        this.ledger.closeSegment(seg.id, 'closed', 'clear')
        if (seg.session_id) this.loaded.delete(seg.session_id)
      }
    }
    this.ledger.setMeta(`clear_at:${chatId}`, String(Date.now()))
    this.ledger.event(chatId, 'clear', { segment: seg?.id ?? null })
    this.log.info('command.clear', { chat: chatId, segment: seg?.id ?? null })
    return '【系统】已清空这段对话的上下文（聊过的要点留了一份摘要），下一条消息从新会话开始。'
  }

  /** 压缩 = 现在就换段：写一份摘要（可以带主人交代的重点），新会话带着摘要和最近的原话（和 /clear 的区别：原话也带） */
  private async cmdCompact(chatId: string, focus: string): Promise<string> {
    const seg = this.ledger.activeSegment(chatId)
    if (!seg?.session_id || this.ledger.segmentTurnsOfKind(seg.id, 'message') === 0) return '【系统】这段对话还没聊什么，不用压缩。'
    await this.ensureDsh()
    const r = await this.rollSegment(chatId, seg, 'compact', focus || undefined)
    this.log.info('command.compact', { chat: chatId, segment: seg.id, summary: r.how, summary_chars: r.chars, focus: focus.length > 0 })
    return compactReply(r, seg.used_tokens)
  }

  private async cmdModel(chatId: string, args: string): Promise<string> {
    const a = args.trim()
    const b = this.brain
    const cur = { provider: b.provider, model: b.model }
    const file = this.configBrain
    if (a === '' || a === 'status') {
      const seg = this.ledger.activeSegment(chatId)
      const budget = seg ? this.budgetFor(seg) : null
      return [
        `【系统】现在用的模型：${b.provider} / ${b.model}${b.reasoningEffort ? `（思考 ${b.reasoningEffort}）` : ''}`,
        b.provider === file.provider && b.model === file.model ? '来自配置文件。' : `这是用命令换的；配置文件里是 ${file.provider} / ${file.model}，/model default 换回去。`,
        ...(seg?.used_tokens ? [`这段对话已用 ${seg.used_tokens} token${budget ? `，到 ${budget} 换段` : ''}。`] : []),
        '看能换哪些：/model list；换模型：/model <模型名>。',
      ].join('\n')
    }
    if (a === 'default') {
      if (b.provider === file.provider && b.model === file.model) return `【系统】现在用的就是配置文件里的模型：${file.provider} / ${file.model}。`
      this.setOverride(null)
      return `【系统】已换回配置文件里的模型：${file.provider} / ${file.model}，下一条消息起生效。`
    }
    const choices = await this.modelChoicesNow()
    if (choices.length === 0) return '【系统】暂时拿不到可选模型的列表，稍后再试。'
    if (a === 'list') return formatModelList(choices, cur)
    const r = resolveModel(a, choices)
    if ('error' in r) return `【系统】${r.error}`
    return this.switchTo(r.ok)
  }

  private async cmdProvider(chatId: string, args: string): Promise<string | null> {
    const a = args.trim()
    // /provider refresh <名字>、/provider remove <名字>：交给注入的 ProviderCommands（本批的 T4）。不在命令队列里等，
    // 立刻让出，好让"同一家正在刷新"的第二次请求能被接住（方案 3.6、3.4.5）
    const m = a.match(/^(refresh|remove)(?:\s+([\s\S]*))?$/i)
    if (m) {
      const sub = m[1]!.toLowerCase()
      const rest = (m[2] ?? '').trim()
      if (!this.providerCommand) return `【系统】暂时不能${sub === 'remove' ? '删除' : '刷新'}供应商。`
      void this.providerCommand(sub, rest, chatId)
        .then(t => (t ? this.sender.send({ chatId, turnId: null, callSeq: 0, text: t, kind: 'system' }) : undefined))
        .catch(e => this.log.warn('command.failed', { name: 'provider', err: safeError(e) }))
      return null
    }
    const views = await this.providerViews()
    const cur = { provider: this.brain.provider, model: this.brain.model }
    if (a === 'help') return HELP_TEXT
    if (a === 'default') {
      const file = this.configBrain
      if (cur.provider === file.provider && cur.model === file.model) return `【系统】现在用的就是配置文件里的模型：${file.provider} / ${file.model}。`
      this.setOverride(null)
      return `【系统】已换回配置文件里的模型：${file.provider} / ${file.model}，下一条消息起生效。`
    }
    if (a === '' || a === 'list' || a === 'status') return formatProviders(views, cur, { inGroup: isGroupChat(chatId) })
    const p = providersOf(this.modelChoices).find(x => normName(x) === normName(a)) ?? this.viewName(a, views, true)
    if (!p) return `【系统】没有 ${a} 这个可用的供应商。用 /provider 看有哪些。`
    if (p === cur.provider) return `【系统】现在用的就是 ${p}（模型 ${cur.model}）。`
    // 配置文件里用的就是这个供应商：换回配置文件里的模型；否则用它的第一个模型
    const file = this.configBrain
    const choices = await this.modelChoicesNow()
    const pick = choices.find(c => normName(c.provider) === normName(p) && p === file.provider && c.model === file.model)
      ?? choices.find(c => normName(c.provider) === normName(p))
    if (!pick) return `【系统】没有 ${a} 这个可用的供应商。用 /provider 看有哪些。`
    return this.switchTo(pick)
  }

  /** 在可用供应商视图里按规整名找实际名字；onlyEnabled 时只找启用的 */
  private viewName(name: string, views: ProviderView[], onlyEnabled: boolean): string | undefined {
    const want = normName(name)
    return views.find(v => (!onlyEnabled || v.enabled) && normName(v.name) === want)?.name
  }

  private switchTo(c: ModelChoice): string {
    if (c.provider === this.brain.provider && c.model === this.brain.model) return `【系统】现在用的就是 ${c.provider} / ${c.model}。`
    const k = this.keyStatus(c.provider)
    if (k.status === 'missing') {
      const hint = k.env && this.fileRoutes[c.provider] ? `凭据文件里填 ${k.env}` : '点「修改」→「密钥」补上'
      return `【系统】${c.provider} 还没配密钥，先不换。${hint}`
    }
    const crossProvider = this.identityOfProvider(c.provider) !== this.identity(this.brain)
    this.setOverride(c)
    const lines = [`【系统】已换成 ${c.provider} / ${c.model}，下一条消息起生效。这个 bot 的所有聊天都换，重启后保持；/model default 换回配置文件里的。`]
    if (crossProvider) lines.push('换到了另一家供应商：下一条消息会先让现在的模型写一份交接摘要，再在新供应商上开新会话。')
    const entry = this.selfByName(c.provider)?.entry
    if (entry && entry.meta.guessedContext.includes(c.model)) lines.push(`这个模型的上下文长度未知，按 ${DEFAULT_CONTEXT} 算；如果它实际更小，请在 /model →「管理模型」里改。`)
    return lines.join('\n')
  }

  /** 供应商身份（用于判断"换到另一家"）：自建的带 epoch */
  private identityOfProvider(provider: string): string {
    const epoch = this.epochOf(provider)
    return epoch === null ? provider : `${provider}@${epoch}`
  }

  // ─── 管理台换模型（本机接口 /v1/model）：和 /model 命令同一套逻辑 ───

  async modelInfo(): Promise<{ current: ModelChoice; config: ModelChoice; choices: ModelChoice[] }> {
    const file = this.configBrain
    let choices: ModelChoice[] = []
    try { choices = await this.modelChoicesNow() } catch (e) { this.log.warn('api.model_choices_failed', { err: safeError(e) }) }
    return { current: { provider: this.brain.provider, model: this.brain.model }, config: { provider: file.provider, model: file.model }, choices }
  }

  async modelSet(spec: string): Promise<{ ok: boolean; text: string; current: ModelChoice }> {
    const before = this.keyOf(this.brain)
    const s = spec.trim()
    const text = s === 'default' ? await this.cmdModel('', 'default') : s ? await this.cmdModel('', s) : '【系统】没给模型名。'
    const ok = this.keyOf(this.brain) !== before || /现在用的就是/.test(text)
    return { ok, text: text.replace(/^【系统】/, ''), current: { provider: this.brain.provider, model: this.brain.model } }
  }

  // ─── /model、/provider 换的模型：记在账本里，重启后保持；配置文件里的模型改了就作废（以后改的为准） ───

  /** 这个供应商在自建里（名字匹配规整名）；不在返回 null */
  private selfByName(provider: string): { name: string; entry: ProviderEntry } | null {
    const want = normName(provider)
    for (const [n, e] of Object.entries(this.sharedProviders?.valid ?? {})) if (normName(n) === want) return { name: n, entry: e }
    return null
  }

  /**
   * 把账本里的覆盖（brain_override）叠到配置文件里的 brain 上（方案 3.2 第 8、9 条）：
   * - config changed：配置文件里的供应商/模型/强度改了 → 清覆盖。
   * - provider removed / model removed：确证没了才清（写账本 brain.override_cleared）。
   * - 暂时不可用（providers.json 读不了、条目不合格、被同名遮住、没有模型）不清覆盖，只在内存里回落配置文件，
   *   记 brain.override_suspended，恢复后自动回到覆盖。
   */
  private withOverride(file: Brain): Brain {
    let o: { provider?: string; model?: string; effort?: string; configKey?: string } | null = null
    try { o = JSON.parse(this.ledger.getMeta('brain_override') || 'null') } catch { o = null }
    if (!o || !o.provider || !o.model) return file
    if (o.configKey !== overrideKey(file)) {
      this.ledger.setMeta('brain_override', '')
      this.log.info('brain.override_cleared', { reason: 'config changed' })
      return file
    }
    const eff = (o.effort ?? file.reasoningEffort) as Brain['reasoningEffort']
    const apply = (provider: string, model: string): Brain => ({ ...file, provider, model, reasoningEffort: eff })
    const p = o.provider
    const want = normName(p)
    if (p === 'deepseek-official' || Object.prototype.hasOwnProperty.call(this.fileRoutes, p)) {
      const route = this.fileRoutes[p]
      if (route && !route.models.some(m => m.id === o.model)) {
        this.ledger.setMeta('brain_override', '')
        this.log.info('brain.override_cleared', { reason: 'model removed' })
        return file
      }
      return apply(p, o.model)
    }
    // 自建：按"暂时不可用 / 确证没了"分开处理
    if (!this.providersReadable) { this.log.info('brain.override_suspended', { reason: 'providers unreadable' }); return file }
    if (this.isShadowed(p)) { this.log.info('brain.override_suspended', { reason: 'shadowed' }); return file }
    const found = this.selfByName(p)
    if (!found) {
      if ((this.sharedProviders?.invalid ?? []).some(i => normName(i.name) === want)) { this.log.info('brain.override_suspended', { reason: 'invalid entry' }); return file }
      this.ledger.setMeta('brain_override', '')
      this.log.info('brain.override_cleared', { reason: 'provider removed' })
      return file
    }
    if (found.entry.route.models.length === 0) { this.log.info('brain.override_suspended', { reason: 'no models' }); return file }
    if (!found.entry.route.models.some(m => m.id === o.model)) {
      this.ledger.setMeta('brain_override', '')
      this.log.info('brain.override_cleared', { reason: 'model removed' })
      return file
    }
    return apply(found.name, o.model)
  }

  /** 写覆盖：切模型（effort 丢掉，回到配置文件里的强度）或只改强度（provider/model 用当前值 + effort） */
  private setOverride(c: ModelChoice | null, effort?: string): void {
    const file = this.configBrain
    const base = c ?? { provider: this.brain.provider, model: this.brain.model }
    const rec = c
      ? { provider: c.provider, model: c.model, ...(effort ? { effort } : {}), configKey: overrideKey(file) }
      : effort ? { provider: base.provider, model: base.model, effort, configKey: overrideKey(file) } : null
    // 切到配置文件里那个模型、且不设强度 = 不需要覆盖
    const same = !rec || (base.provider === file.provider && base.model === file.model && !effort)
    this.ledger.setMeta('brain_override', same ? '' : JSON.stringify(rec))
    this.brain = this.withOverride(file)
    this.log.info('brain.override', { provider: this.brain.provider, model: this.brain.model, effort: this.brain.reasoningEffort ?? null, from_config: same })
  }

  private currentOverride(): { provider?: string; model?: string; effort?: string } | null {
    try { return JSON.parse(this.ledger.getMeta('brain_override') || 'null') } catch { return null }
  }

  private noteOptions(opts: unknown): void {
    const c = parseModelChoices(opts)
    if (c.length) this.modelChoices = c
  }

  /**
   * 可选模型（/model 命令、GET /v1/model 共用；向导的自建供应商切换列表另取 providers.json 全量，未经此过滤）：dsh 回报的清单，再按网关此刻已读到的
   * providers.json 过滤自建供应商——dsh 等空闲才重启，重启前它报的还是启动时的旧路由。
   */
  private async modelChoicesNow(): Promise<ModelChoice[]> {
    return this.onlyCurrentRoutes(await this.dshModelChoices())
  }

  /**
   * 自建供应商只留当前路由里还有的模型；当前路由里新增、旧 dsh 还没有的不补（选了 dsh 也用不了，重启后自然出现）。
   * 当前路由里没有这家（已删、停用、0 个模型——0 个模型按 mergeRoutes 的既有语义不交给 dsh）：整家去掉。
   * 内置 deepseek-official 与本 bot 配置文件里的路由原样保留。只读内存里已合并的路由，不读盘。
   */
  private onlyCurrentRoutes(choices: ModelChoice[]): ModelChoice[] {
    const routes = this.providerMerge?.routes
    if (!routes) return choices
    const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)
    const ids = new Map<string, Set<string>>()
    return choices.filter(c => {
      if (c.provider === 'deepseek-official' || own(this.fileRoutes, c.provider)) return true
      let set = ids.get(c.provider)
      if (!set) {
        set = new Set((own(routes, c.provider) ? routes[c.provider]!.models : []).map(m => m.id))
        ids.set(c.provider, set)
      }
      return set.has(c.model)
    })
  }

  /** dsh 回报的可选模型：用最近一次的；还没有就开一个临时会话问一下（不发请求，不花钱） */
  private async dshModelChoices(): Promise<ModelChoice[]> {
    // 正在换新 dsh 进程（或正要换）：旧进程的模型表不能再用，否则「刚建好/刚切过来」
    // 的供应商会拿不到它那条新路由（3.8 现读让「看到新供应商」早于「dsh 里真有了它」）。
    if (this.restarting || this.restartPending) this.modelChoices = []
    if (this.modelChoices.length) return this.modelChoices
    await this.ensureDsh()
    const conn = this.dsh.conn
    if (!conn) throw new AcpExited('session/new')
    const s = await conn.request<{ sessionId: string; configOptions?: any[] }>('session/new', { cwd: this.cfg.workDir, mcpServers: [] }, 60_000)
    void conn.request('session/close', { sessionId: s.sessionId }, 15_000).catch(() => {})
    this.noteOptions(s.configOptions)
    return this.modelChoices
  }

  /** 供应商的密钥配没配：只看凭据文件里有没有像样的值，绝不读出、打印值本身 */
  private keyStatus(provider: string): { status: KeyStatus; env?: string } {
    if (provider === 'deepseek-official') return { status: this.credRef('DEEPSEEK_API_KEY') ? 'ok' : 'missing', env: 'DEEPSEEK_API_KEY' }
    const fileRoute = this.fileRoutes[provider]
    const env = fileRoute ? fileRoute.apiKeyEnv : this.selfByName(provider)?.entry.route.apiKeyEnv
    if (!fileRoute && !env) return { status: 'unknown' }
    if (!env) return { status: 'none' }
    return { status: this.credRef(env) ? 'ok' : 'missing', env }
  }

  /**
   * 现读 providers.json（方案 3.8：GET /v1/model 的 providers 每次请求都现读）。
   * 与 watchConfig 同样在发现变化时重算路由、按需空闲重启 dsh —— 否则「看到新供应商」与
   * 「dsh 里真的有了这条路由」会脱节，紧接着的 /model <供应商>/<模型> 会用到旧 dsh 的模型表。
   * 用 force=false：文件没变时只做一次 statSync，不写日志、不重启。
   */
  private reloadProvidersForView(): void { this.reloadProvidersNow(false) }

  /** 供应商视图（/provider 列表、GET /v1/model 的 providers 都用它；绝不含密钥、地址） */
  async providerViews(): Promise<ProviderView[]> {
    this.reloadProvidersForView()
    try { await this.modelChoicesNow() } catch (e) { this.log.warn('api.model_choices_failed', { err: safeError(e) }) }
    const countOf = (p: string) => this.modelChoices.filter(c => c.provider === p).length
    const known = this.modelChoices.length > 0
    const views: ProviderView[] = [
      { name: 'deepseek-official', source: 'builtin', api: 'deepseek-official', models: known ? countOf('deepseek-official') : null, key: this.credRef('DEEPSEEK_API_KEY') ? 'ok' : 'missing', keyEnv: 'DEEPSEEK_API_KEY', enabled: true, note: null, lastRefresh: null },
    ]
    for (const [name, route] of Object.entries(this.fileRoutes)) {
      const env = typeof route.apiKeyEnv === 'string' ? route.apiKeyEnv : null
      views.push({ name, source: 'config', api: route.api, models: known ? countOf(name) : null, key: env ? (this.credRef(env) ? 'ok' : 'missing') : 'none', keyEnv: env, enabled: true, note: null, lastRefresh: null })
    }
    const snap = this.sharedProviders
    const shadowed = new Set(this.providerMerge?.shadowed ?? [])
    for (const [name, e] of Object.entries(snap?.valid ?? {})) {
      const shadow = shadowed.has(name)
      views.push({ name, source: 'custom', api: e.route.api, models: e.route.models.length, key: this.credRef(e.route.apiKeyEnv) ? 'ok' : 'missing', keyEnv: null, enabled: !shadow, note: shadow ? '和本 bot 配置文件里的路由同名，未启用' : null, lastRefresh: e.meta.lastRefresh })
    }
    for (const i of this.providerMerge?.invalid ?? []) {
      if (views.some(v => v.name === i.name)) continue
      views.push({ name: i.name, source: 'custom', api: null, models: null, key: 'unknown', keyEnv: null, enabled: false, note: `配置有误，未启用（${i.why}）`, lastRefresh: null })
    }
    return views
  }

  /** 问 dsh 当前模型支持哪些思考档（临时会话，不发模型请求，用完立即关闭；按"供应商/模型"缓存，dsh 重启清空） */
  async effortChoicesNow(): Promise<string[]> {
    const key = `${this.brain.provider}/${this.brain.model}`
    const cached = this.effortCache.get(key)
    if (cached) return cached
    // 当前模型旧 dsh 里没有、要等重启：不向旧 dsh 试探（会被拒），档位留到重启后再问
    if (await this.effortNeedsRestart()) return []
    await this.ensureDsh()
    const conn = this.dsh.conn
    if (!conn) throw new AcpExited('session/new')
    const s = await conn.request<{ sessionId: string; configOptions?: any[] }>('session/new', { cwd: this.cfg.workDir, mcpServers: [] }, 60_000)
    try {
      const r = await conn.request<{ configOptions?: any[] }>('session/set_config_option', { sessionId: s.sessionId, configId: 'model', value: modelValue(this.brain) }, 30_000)
      const opt = (r?.configOptions ?? []).find((o: any) => o?.id === 'reasoning_effort')
      const values: string[] = Array.isArray(opt?.options) ? opt.options.map((x: any) => String(x?.value ?? '')).filter((v: string) => v !== '') : []
      this.effortCache.set(key, values)
      return values
    } finally {
      void conn.request('session/close', { sessionId: s.sessionId }, 15_000).catch(() => {})
    }
  }

  /**
   * 有待执行的重启、当前模型是旧 dsh 里没有的新模型（notInOldDsh），要等下一条消息重启 dsh 后才能用：思考强度此刻问不到。
   * 旧 dsh 的模型表还没有时先补问一次（临时会话，不发模型请求）；问不到就按"不需要等"处理，走原来的路
   */
  private async effortNeedsRestart(): Promise<boolean> {
    // 没有待执行的重启：运行中的 dsh 就是按当前路由起的，照旧去问
    if (!this.restartPending) return false
    if (this.modelChoices.length === 0) {
      try { await this.dshModelChoices() } catch { return false }
    }
    return this.notInOldDsh(this.brain)
  }

  // ─── 给按钮引导（/provider、/model）的门面：只暴露引导需要的整体状态操作 ───

  /** 自建供应商（校验通过的）对外视图：名字、格式、地址、键名、模型（含上下文与是否猜的）、是否启用 */
  private customAll(): { name: string; api: ProviderApi; baseURL: string; keyEnv: string; models: { id: string; ctx: number; guessed: boolean }[]; manualIds: string[]; enabled: boolean }[] {
    const shadow = new Set(this.providerMerge?.shadowed ?? [])
    const invalid = new Set((this.providerMerge?.invalid ?? []).map(i => normName(i.name)))
    const out: { name: string; api: ProviderApi; baseURL: string; keyEnv: string; models: { id: string; ctx: number; guessed: boolean }[]; manualIds: string[]; enabled: boolean }[] = []
    for (const [name, e] of Object.entries(this.sharedProviders?.valid ?? {})) {
      out.push({
        name, api: e.route.api, baseURL: e.route.baseURL, keyEnv: e.route.apiKeyEnv,
        models: e.route.models.map(m => ({ id: m.id, ctx: m.contextWindow, guessed: e.meta.guessedContext.includes(m.id) })),
        manualIds: [...e.meta.manualModels],
        enabled: !shadow.has(name) && !invalid.has(normName(name)),
      })
    }
    return out
  }

  /** /model 主菜单的文字（和 /model status 相同） */
  private cmdModelStatus(chatId: string): string {
    const b = this.brain
    const file = this.configBrain
    const seg = this.ledger.activeSegment(chatId)
    const budget = seg ? this.budgetFor(seg) : null
    return [
      `【系统】现在用的模型：${b.provider} / ${b.model}${b.reasoningEffort ? `（思考 ${b.reasoningEffort}）` : ''}`,
      b.provider === file.provider && b.model === file.model ? '来自配置文件。' : `这是用命令换的；配置文件里是 ${file.provider} / ${file.model}，/model default 换回去。`,
      ...(seg?.used_tokens ? [`这段对话已用 ${seg.used_tokens} token${budget ? `，到 ${budget} 换段` : ''}。`] : []),
      '看能换哪些：/model list；换模型：/model <模型名>。',
    ].join('\n')
  }

  /**
   * 当前覆盖里的思考档位（本机接口 GET /v1/effort 的 current，INTERFACE 3.5：没有覆盖时为 null）。
   * 与 Telegram 的「现在就是「X」」判定用同一份覆盖（brain_override），不掺配置文件里的默认档位
   */
  overrideEffort(): string | null { return this.currentOverride()?.effort ?? null }

  /** 只改思考强度：目标档位在当前模型支持的档位里才设（方案 3.5.2、S9） */
  private async setEffortForWizard(v: string): Promise<{ ok: boolean }> {
    let opts: string[] = []
    try { opts = await this.effortChoicesNow() } catch { return { ok: false } }
    if (!opts.includes(v)) return { ok: false }
    this.setOverride(null, v)
    return { ok: true }
  }

  /** 「换回配置文件里的」（方案 3.5.2） */
  private revertToConfigForWizard(): string {
    const file = this.configBrain
    if (!this.currentOverride()?.provider) return `【系统】现在用的就是配置文件里的模型：${file.provider} / ${file.model}。`
    const cross = this.identityOfProvider(this.brain.provider) !== this.identityOfProvider(file.provider)
    this.setOverride(null)
    const fe = file.reasoningEffort ? `（思考 ${file.reasoningEffort}）` : ''
    let text = `【系统】已换回配置文件里的模型：${file.provider} / ${file.model}${fe}，下一条消息起生效。`
    if (cross) text += '\n换到了另一家供应商：下一条消息会先让现在的模型写一份交接摘要，再在新供应商上开新会话。'
    return text
  }

  /** 给按钮引导注入的门面（T5）。返回的对象满足 wizard 的 WizardEngine 结构 */
  wizardFacade() {
    return {
      views: () => this.providerViews(),
      choices: () => this.modelChoicesNow(),
      efforts: () => this.effortChoicesNow(),
      effortNeedsRestart: () => this.effortNeedsRestart(),
      overrideEffort: () => this.overrideEffort(),
      switchTo: (c: ModelChoice) => this.switchTo(c),
      setEffort: (v: string) => this.setEffortForWizard(v),
      revert: () => this.revertToConfigForWizard(),
      current: () => ({ provider: this.brain.provider, model: this.brain.model, effort: this.brain.reasoningEffort ?? null }),
      config: () => ({ provider: this.configBrain.provider, model: this.configBrain.model, effort: this.configBrain.reasoningEffort ?? null }),
      clearOverride: () => { this.setOverride(null); return { provider: this.brain.provider, model: this.brain.model } },
      configRoutes: () => Object.keys(this.fileRoutes),
      providersReadable: () => this.providersReadable,
      customAll: () => this.customAll(),
      modelStatusText: (chatId: string) => this.cmdModelStatus(chatId),
    }
  }

  /** 凭据文件里某个键的值（像样的才返回，否则 null）。只给网关自己用，绝不写日志、不回给模型。 */
  private credRef(name: string): string | null {
    let refs: Record<string, unknown> = {}
    try { refs = (Bun.YAML.parse(readFileSync(this.cfg.credentialsPath, 'utf8')) as { refs?: Record<string, unknown> })?.refs ?? {} } catch {}
    const v = refs[name]
    return typeof v === 'string' && /^[\x21-\x7e]{8,}$/.test(v.trim()) ? v.trim() : null
  }

  // ─── 通知主人 ───

  /**
   * 上下文超长通知主人（方案 3.2 第 10 条）：同一模型 10 分钟内只通知一次（notifyOwner 自带按 key 节流）。
   * 文案里带当前供应商/模型，提醒主人可能把上下文长度填大了。
   */
  private async notifyOverflow(): Promise<void> {
    const b = this.brain
    await this.notifyOwner(`overflow:${b.provider}/${b.model}`, `${b.provider} / ${b.model} 的上下文超长了，已换新会话。如果它的上下文长度填大了，请在 /model →「管理模型」里改小。`)
  }

  async notifyOwner(key: string, text: string): Promise<void> {
    const last = this.noticeAt.get(key) ?? 0
    if (Date.now() - last < 10 * 60_000) return
    // 线路不通：发了也到不了，先攒着（同 key 只留最新），恢复后再发
    if (this.api.link.state === 'down') {
      this.heldNotices.hold(key, text)
      this.log.info('notify_owner_held', { key })
      return
    }
    await this.deliverNotice(key, text)
  }

  private async deliverNotice(key: string, text: string): Promise<void> {
    this.noticeAt.set(key, Date.now())
    this.ledger.event(null, 'owner_notice', { key })
    for (const owner of this.cfg.gw.owners) {
      await this.sender.send({ chatId: owner, turnId: null, callSeq: 0, text: `【系统】${text}`, kind: 'system' }).catch(e => this.log.warn('notify_owner_failed', { err: safeError(e) }))
    }
  }

  /** 恢复后发出攒着的主人通知（每个 key 一条） */
  private async flushHeldNotices(): Promise<void> {
    for (const [key, text] of this.heldNotices.drain()) {
      // 发到一半又断了：剩下的放回去，等下一次恢复
      if (this.api.link.state === 'down') { this.heldNotices.hold(key, text); continue }
      await this.deliverNotice(key, text)
    }
  }

  // ─── 配置热更新：换模型不重启；改人设或路由要等全部空闲再重启 dsh ───

  private watchConfig(): void {
    this.onPoll?.()
    const providersChanged = this.checkProviders(false)
    const cm = mtime(this.cfg.configPath)
    const pm = mtime(this.personaPath())
    // access.json 的语言两键、技能文件也盯着（11.4、11.5）：只是它们变了不重读配置，下面按重启指纹判断，与人设同一条路
    const wk = this.watchKey()
    if (!providersChanged && cm === this.configMtime && pm === this.personaMtime && wk === this.watchedKey) return
    this.watchedKey = wk
    const before = brainKey(this.brain)
    const beforeCap = this.brain.maxInputTokens ?? null
    if (cm !== this.configMtime || pm !== this.personaMtime) {
      this.configMtime = cm
      this.personaMtime = pm
      this.features = this.readFeatures()
      const nb = reloadBrain(this.cfg.configPath, Object.keys(this.sharedProviders?.valid ?? {}))
      if (!nb) { this.log.warn('config.reload_failed', { path: 'configs/<bot>.yml' }); return }
      this.fileRoutes = nb.routes
      this.providerMerge = mergeRoutes(this.fileRoutes, this.sharedProviders)
      this.configBrain = { ...nb, routes: this.providerMerge.routes }
    }
    this.brain = this.withOverride(this.configBrain)
    const b = this.brain
    if (brainKey(b) !== before || (b.maxInputTokens ?? null) !== beforeCap) {
      this.log.info('config.brain_changed', { provider: b.provider, model: b.model, effort: b.reasoningEffort ?? null, max_input_tokens: b.maxInputTokens ?? null })
    }
    const fp = restartFingerprint(this.patchInput())
    if (fp !== this.fingerprint && this.dsh.running) {
      this.log.info('config.restart_needed', { reason: 'persona or routes changed' })
      this.restartPending = true
      if (this.runningCount === 0) void this.restartIdle()
    }
  }

  private providersPath(): string { return join(this.cfg.root, 'providers.json') }

  /** providers.json 的 mtime+inode+大小指纹（改名替换后 inode 必变，避免秒级 mtime 漏判） */
  private providersSignature(): string {
    try { const s = statSync(this.providersPath()); return `${s.mtimeMs}:${s.ino}:${s.size}` } catch { return '' }
  }

  /**
   * 发现并读入 providers.json（方案 3.2 第 2 条、Q1）：指纹没变且不强制就跳过；变了就重读并重算路由。
   * 启动读坏当空、运行中读坏保留旧值；返回是否真的重算了。
   */
  private checkProviders(force: boolean): boolean {
    const sig = this.providersSignature()
    if (!force && sig === this.providersSig) return false
    this.providersSig = sig
    let snap: ProvidersSnapshot | null = null
    try {
      snap = readProviders(this.providersPath())
      this.providersReadable = true
    } catch (e) {
      if (!(e instanceof ProvidersUnreadable)) throw e
      this.providersReadable = false
      this.log.warn('providers.reload_failed', { err: safeError(e), kept_previous: this.sharedProviders !== null })
      return false
    }
    this.sharedProviders = snap
    const merged = mergeRoutes(this.fileRoutes, snap)
    for (const s of merged.shadowed) this.log.warn('providers.shadowed', { name: s })
    for (const i of merged.invalid) this.log.warn('providers.entry_skipped', { name: i.name, why: i.why })
    if (snap.droppedPending > 0) this.log.warn('providers.entry_skipped', { name: null, why: '待删登记的键名不合规则，已丢弃' })
    this.providerMerge = merged
    this.configBrain = { ...this.cfg.brain, routes: merged.routes }
    this.log.info('providers.reloaded', { custom: Object.keys(merged.enabled).length, routes: Object.keys(merged.routes).length })
    return true
  }

  /**
   * 收到 providers.json 改动的通知（ProviderService.onChanged）：立刻重读、重算、必要时空闲重启（方案 Q1）。
   * force=false 供「读接口现读」用：文件没变就什么都不做。
   */
  reloadProvidersNow(force = true): void {
    if (this.checkProviders(force)) this.brain = this.withOverride(this.configBrain)
    const fp = restartFingerprint(this.patchInput())
    if (fp !== this.fingerprint && this.dsh.running) {
      this.log.info('config.restart_needed', { reason: 'routes changed' })
      this.restartPending = true
      if (this.runningCount === 0) void this.restartIdle()
    }
  }

  /**
   * 这一轮要用的供应商还不在正在运行的 dsh 里、又有待执行的重启：先重启再处理（方案 3.2 第 3 条）。
   * 自建供应商这家旧 dsh 里有、但当前模型是 providers.json 新加的（旧 dsh 回报的清单里没有）：同样先重启，
   * 否则这一轮在旧 dsh 上设模型会被拒。
   */
  private async restartForRouteIfNeeded(b: { provider: string; model: string }): Promise<void> {
    // 正在停止：不再为路由重启（dsh 交给 engine.stop 处理；调用方随后看到停止就不开轮）
    if (this.stopping) return
    // 别的轮已在为路由补重启：等那一次做完（合并成一次，不再各停一次 dsh），再按自己的路由核对一遍——
    // 重启期间配置可能又变了。那一次已清掉 restartPending 时这里直接返回，不会一直递归
    if (this.routeRestart) {
      this.routeWaiters++
      try { await this.routeRestart } finally { this.routeWaiters-- }
      return this.restartForRouteIfNeeded(b)
    }
    if (!this.restartPending) return
    const provider = b.provider
    if (this.modelChoices.some(c => c.provider === provider) && !this.notInOldDsh(b)) return
    this.log.info('dsh.restart_for_route', { provider, model: b.model })
    this.routeWaiters++
    this.routeRestart = (async () => {
      // 等真正在跑的轮结束；同样在这里等重启的轮（含自己）还没开轮，不等它们，免得互等到超时
      const end = Date.now() + 30_000
      while (!this.stopping && this.runningCount - this.routeWaiters > 0 && Date.now() < end) await sleep(50)
      // 等待中开始停止：不停也不拉起 dsh，交给 engine.stop
      if (this.stopping) return
      this.restartPending = false
      this.restarting = (async () => { await this.dsh.stop(); this.loaded.clear() })().finally(() => { this.restarting = null })
      await this.restarting
      await this.ensureDsh().catch(() => {})
    })().finally(() => { this.routeRestart = null })
    try { await this.routeRestart } finally { this.routeWaiters-- }
    // 发起者同样复核一遍：重启期间配置又变了（restartPending 重新为真）才会再重启，否则直接返回
    return this.restartForRouteIfNeeded(b)
  }

  /** 自建供应商的模型在网关当前路由里、但不在旧 dsh 回报的原始清单（this.modelChoices）里；内置与本 bot 配置文件里的路由不算 */
  private notInOldDsh(c: { provider: string; model: string }): boolean {
    if (c.provider === 'deepseek-official' || Object.prototype.hasOwnProperty.call(this.fileRoutes, c.provider)) return false
    const routes = this.providerMerge?.routes
    if (!routes || !Object.prototype.hasOwnProperty.call(routes, c.provider)) return false
    if (!routes[c.provider]!.models.some(m => m.id === c.model)) return false
    return !this.modelChoices.some(x => x.provider === c.provider && x.model === c.model)
  }

  /** 供应商身份（方案 3.2 第 6 条）：名字；自建的再加 @<epoch> */
  private identity(b: Brain): string {
    const epoch = this.epochOf(b.provider)
    return epoch === null ? b.provider : `${b.provider}@${epoch}`
  }

  private keyOf(b: Brain): string { return `${this.identity(b)}/${b.model}/${b.reasoningEffort ?? ''}` }

  private epochOf(provider: string): number | null {
    const want = normName(provider)
    for (const [n, e] of Object.entries(this.sharedProviders?.valid ?? {})) if (normName(n) === want) return e.meta.epoch
    return null
  }

  private isShadowed(provider: string): boolean {
    const want = normName(provider)
    return Object.keys(this.fileRoutes).some(n => normName(n) === want)
  }

  /** 旧身份（名字[+@epoch]）现在还原样在不在（在的话才在旧会话里写摘要，方案 3.2 第 6 条） */
  private identityStillExists(from: string): boolean {
    const at = from.lastIndexOf('@')
    if (at > 0 && /^\d+$/.test(from.slice(at + 1))) {
      const name = from.slice(0, at)
      const epoch = this.epochOf(name)
      return epoch !== null && String(epoch) === from.slice(at + 1)
    }
    return from === 'deepseek-official' || !!this.fileRoutes[from]
  }

  private async restartIdle(): Promise<void> {
    // 正在停止：dsh 交给 engine.stop，不再空闲重启（免得与停止抢着停 dsh、在账本关闭后读待处理聊天）
    if (this.stopping || !this.restartPending || this.runningCount > 0) return
    this.restartPending = false
    this.log.info('dsh.restart_idle')
    this.restarting = (async () => {
      await this.dsh.stop()
      this.loaded.clear()
    })().finally(() => { this.restarting = null })
    await this.restarting
    // 空闲时直接拉起新进程，让新路由立刻可用（方案 3.2 第 2 条）
    await this.ensureDsh().catch(e => { if (!(e instanceof EngineStopping)) this.log.warn('dsh.restart_failed', { err: safeError(e) }) })
    for (const c of this.ledger.chatsWithPending()) this.schedule(c)
  }

  // ─── 健康 ───

  private async probe(): Promise<void> {
    const conn = this.dsh.conn
    if (!conn || !this.dsh.running) return
    try {
      await conn.request('session/list', {}, 5_000)
      this.lastProbeOkAt = Date.now()
      this.probeFailures = 0
    } catch (e) {
      if (!(e instanceof AcpTimeout)) { this.lastProbeOkAt = Date.now(); return } // 回了错误也说明它还活着
      this.probeFailures++
      this.log.warn('dsh.probe_timeout', { failures: this.probeFailures })
      if (this.probeFailures >= 2 && this.runningCount === 0) {
        this.log.error('dsh.unresponsive_restart')
        await this.dsh.stop(2_000)
        this.loaded.clear()
      }
    }
  }

  health(extra: { pollLastOkAt: number; pollConflict: boolean; pollError: string | null }) {
    const now = Date.now()
    const g = this.cfg.gw
    const problems: string[] = []
    const pollAge = now - extra.pollLastOkAt
    if (pollAge > linkStaleAfterMs(g)) problems.push(`Telegram 已经 ${Math.round(pollAge / 1000)} 秒没有拉取成功`)
    if (extra.pollConflict) problems.push('同一个令牌有别的程序在收消息（旧系统的 bot 停了吗？）')
    const chats = this.ledger.oldestUnprocessed().map(r => {
      const st = this.chats.get(r.chat_id)
      const at = st?.active
      const age = now - r.received_at
      const item: Record<string, unknown> = { chat_id: r.chat_id, oldest_unprocessed_ms: age }
      if (at) {
        item.turn = { id: at.turnId, running_ms: now - at.startedAt, since_progress_ms: now - at.lastProgressAt }
        if (at.toolsInFlight === 0 && now - at.lastProgressAt > g.stallWarnMs) problems.push(`聊天 ${r.chat_id} 这一轮已经 ${Math.round((now - at.lastProgressAt) / 1000)} 秒没有进展`)
      }
      const limit = Math.max(g.stallCancelMs * 2, 10 * 60_000)
      if (!at && age > limit) problems.push(`聊天 ${r.chat_id} 有消息等了 ${Math.round(age / 1000)} 秒还没处理`)
      return item
    })
    if (!this.dsh.running && this.dshFailures > 0) problems.push(`模型进程没在运行（连续启动失败 ${this.dshFailures} 次）`)
    return {
      ok: problems.length === 0,
      problems,
      bot: this.cfg.id,
      // username：启动时向 Telegram 问到的用户名（不带 @），还没问到为 null。适配服务读它给群设置（适配约定 v0.7 5.12.1）
      // can_read_all、can_join_groups：启动时 getMe 的两项，适配服务读它给"刚发现的群"（约定 v1.1 5.20）
      telegram: { last_ok_ms: pollAge, conflict: extra.pollConflict, last_error: extra.pollError, username: this.botUsername || null,
        can_read_all: this.botCaps.canReadAll, can_join_groups: this.botCaps.canJoinGroups,
        // link 管「发」（经探测确认），last_ok_ms / problems 照旧管「收」
        link: this.api.link.state, last_reach_ms: now - this.api.link.lastReachAt,
        link_down_ms: this.api.link.state === 'down' && this.api.link.downAt !== null ? now - this.api.link.downAt : null },
      dsh: { running: this.dsh.running, pid: this.dsh.pid, generation: this.dsh.generation, version: this.dsh.agentVersion, last_probe_ok_ms: this.lastProbeOkAt ? now - this.lastProbeOkAt : null },
      brain: { provider: this.brain.provider, model: this.brain.model, effort: this.brain.reasoningEffort ?? null },
      turns_running: this.runningCount,
      chats,
    }
  }

  healthSource?: () => { pollLastOkAt: number; pollConflict: boolean; pollError: string | null }

  private watchHealth(): void {
    // 线路巡检（规则 a、c）：翻转的日志和恢复后的动作在 onLinkChange 里
    void this.api.link.tick()
    if (!this.healthSource) return
    const h = this.health(this.healthSource())
    if (!h.ok) {
      if (this.unhealthySince === null) { this.unhealthySince = Date.now(); this.log.warn('health.unhealthy', { problems: h.problems }) }
    } else if (this.unhealthySince !== null) {
      const mins = Math.round((Date.now() - this.unhealthySince) / 60_000)
      this.unhealthySince = null
      this.log.info('health.recovered', { minutes: mins })
      if (mins >= 2) void this.notifyOwner('recovered', `刚才卡了约 ${mins} 分钟，已经恢复，积压的消息会陆续补上。`)
    }
  }

  access(): Access { return loadAccess(this.cfg.channelDir) }
}

function mtime(p: string): number {
  try { return statSync(p).mtimeMs } catch { return 0 }
}

/** 修改时间、inode、大小（改名替换后 inode 必变，不怕秒级 mtime 漏判）；不在是空串 */
function stamp(p: string): string {
  try { const s = statSync(p); return `${s.mtimeMs}:${s.ino}:${s.size}` } catch { return '' }
}
