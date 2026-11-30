// 配置加载：configs/<bot>.yml（沿用旧格式，新增 brain 与 gateway 两段）+ 频道目录里的 access.json、.env。
// 目录约定（和用户日常用的 ~/.dsh、旧系统的 ~/.claude 完全分开）：
//   <根>/credentials.yaml              模型密钥（dsh 的凭据文件格式，权限 600）
//   <根>/harness/                      钉死版本的 dsh
//   <根>/bots/<bot>/{state,dsh-home,work,home,logs,media}
// 根目录默认 ~/.dsh-bot，可用环境变量 DSH_BOT_HOME 改。
import { existsSync, readFileSync, statSync } from 'fs'
import { homedir } from 'os'
import { basename, isAbsolute, join, resolve } from 'path'
import { normName, providersPath, readProviders } from './providers/store'

export type Effort = 'off' | 'low' | 'high' | 'max'

export type RouteModel = { id: string; contextWindow?: number; [k: string]: unknown }
export type Route = {
  api: string
  baseURL: string
  apiKeyEnv?: string
  models: RouteModel[]
  [k: string]: unknown
}

export type Brain = {
  provider: string
  model: string
  reasoningEffort?: Effort
  /** 可选的硬上限；不设就按模型窗口 × 80%（M2 起用） */
  maxInputTokens?: number
  /** 自定义 llm-pi-ai 路由（比如本机 provider-proxy）。键是路由名，brain.provider 填它即可使用。 */
  routes: Record<string, Route>
  /** dsh 自带压缩，只作应急开关，默认关 */
  emergencyCompaction: boolean
  /** 停着时在管理台选定的时刻（适配服务 13.7 写）；它变了，账本里聊天时临时切的覆盖就作废 */
  chosenAt?: string
}

export type GatewayOpts = {
  timezone: string
  owners: string[]
  burstWindowMs: number
  burstMaxMs: number
  maxConcurrentTurns: number
  /** 一轮多久没有任何进展就取消 */
  stallCancelMs: number
  /** 一轮多久没有进展时，健康检查就报"活着但不干活" */
  stallWarnMs: number
  /** 模型报错时最多补救几次 */
  maxTurnRetries: number
  /** 换段或崩溃恢复时，新会话开头最多补回多少字的最近原话 */
  seedRecentChars: number
  /** 用到模型上下文窗口的多少比例就换段（方案 10.2：80%） */
  rollRatio: number
  /** 新段开头最多带多少字的长期记忆 */
  memoryMaxChars: number
  /** 写一份摘要最多等多久 */
  summaryTimeoutMs: number
  /** 用账本流水补写摘要时，最多喂给模型多少字 */
  summarySourceMaxChars: number
  /** 两次重试之间的等待（毫秒），按次数取，超出取最后一个 */
  retryBackoffMs: number[]
  /** Telegram 429 时最多原地等多久，超过就如实告诉模型 */
  maxSendWaitMs: number
  telegramApi: string
  pollTimeoutS: number
  /** 高级：自定义 dsh 的启动命令（测试用假 ACP 服务） */
  dshCommand?: string[]
  /** 承诺到点检查的间隔（默认 30 秒） */
  commitPollMs: number
  /** 承诺到点没兑现时，第 1、2 次重试前等多久（默认 5、15 分钟） */
  commitRetryMs: number[]
  /** 被晾追问的检查间隔（默认 60 秒） */
  hangTickMs: number
  /** 测试用：换掉作息查询命令（默认 python3 hang_situation.py <bot> --plan） */
  situationCmd?: string[]
  /** 作息查询结果（含"查不到"）缓存多久（默认 5 分钟） */
  situationTtlMs: number
  /** reply 发得慢（大图）时最多等多久就先告诉模型"还在发"：dsh 等一次工具调用最多 60 秒，超时模型会以为没发出去而重发 */
  replyReturnMs: number
  /** generate_image 先同步等多久（毫秒，默认 10000）：到点还没好就先让模型回话，好了再用系统消息告诉它 */
  imageWaitMs: number
  /** 主人私聊"刚聊过"标记的中立目录（INTERFACE-适配服务 10.5）：默认 ~/.config/claude-dsh-console/shared/last-user，
   *  gateway.last_user_dir 可改（测试用） */
  lastUserDir: string
  /** 群聊记录文件超过多少字节就轮转成 <群号>.jsonl.1（约定 v1.2 5.12.4，缺省 5 MiB；gateway.groups_rotate_bytes 可调，测试用） */
  groupsRotateBytes: number
  /** 导演注入（source=director）收下后超过多久才轮到处理就丢弃不说（约定 v1.2 5.12.3，缺省 90 秒） */
  groupTurnTtlMs: number
  /** 语音服务（仓库里的 voice-bridge）地址，只用本机 */
  voiceBridgeUrl: string
  /** 生图：novelai | comfyui | off。设了 global_cfg 时引擎按共用开关，novelai、comfyui 只在开关读不到时兜底；off 始终不生图 */
  imageProvider: string
  /** NovelAI 的生图技能目录（SKILL.md 是写法说明）；默认仓库里的 skills/novelai-skill */
  imageSkillDir?: string
  /** ComfyUI 的生图技能目录（共用的 comfyui-skill，约定 v1.1 5.21）；默认仓库里的 skills/comfyui-skill */
  comfyuiSkillDir?: string
  /** 壳的全局配置文件（生图引擎的共用开关在里面，约定 v1.1 5.21）；不设就只看 image_provider */
  globalCfg?: string
  /** 生图结果所在目录（允许 reply 发出去），默认 ~/resource/media */
  imageDirs: string[]
  /** 群聊共享图库：两只 bot 唯一共享的生图目录。写侧只认这里的图（默认 ~/resource/media，gateway.sharedMediaDir 可改） */
  sharedMediaDir: string
  /** claude 侧的媒体根目录：只读这里启动时已存在的一级子目录及其 telegram-group（默认 ~/.claude/channels/media） */
  claudeMediaRoot: string
  /** 朋友圈数据库；不设就用仓库里的 state.db */
  botlifeDb?: string
  logLevel: 'debug' | 'info' | 'warn' | 'error'
  logMaxBytes: number
  logKeep: number
  /** 配置文件多久检查一次是否改动 */
  configPollMs: number
  heartbeatMs: number
  probeMs: number
  /** 引导超时（INTERFACE 3.13.4）；到点结束引导 */
  wizardTimeoutMs: number
  /** 引导非正常结束后，多久内把"像密钥"的消息当作迟到密钥删掉（不能关） */
  lateSecretWindowMs: number
  /** 改 providers.json / 凭据文件时等锁的上限 */
  providerLockWaitMs: number
  /** 拉模型列表时每个请求的超时 */
  modelFetchTimeoutMs: number
  /** 删供应商后，多久才从凭据文件删掉它的密钥（给别的 bot 切走的时间；0 = 下一次轮询就删） */
  providerKeyGraceMs: number
  /** 跨供应商换段时，在旧会话里写交接摘要最多等多久 */
  providerSwitchSummaryMs: number
  /** 距最近一次 Telegram 回包多久算"久"（线路判定规则 a 与拉取报警共用）；null = 缺省 max(90 秒, 长轮询超时×3)。只给测试调小 */
  linkDownAfterMs: number | null
  /** 线路恢复后等多久再补发（0 = 立即）；网关启动后同样等这么久。只给测试调小 */
  outageResendDelayMs: number
  /** 停网关时等进行中的轮结束最多多久；到点仍没结束的轮在退出前收尾。上限 15 秒：等待 + 收尾 + 停 dsh 须在 launchd 的 20 秒强杀之前做完 */
  stopWaitMs: number
}

export type BotConfig = {
  id: string
  /** 在朋友圈里用的名字（lifeId，旧系统里的 bot 名）：life_id，没写就取 life_config 的文件名，再没有就是 id */
  lifeId: string
  displayName: string
  configPath: string
  root: string
  botDir: string
  channelDir: string
  /** 长期记忆目录：<频道目录>/memory（MEMORY.md 和主题记忆文件） */
  memoryDir: string
  stateDir: string
  dshHome: string
  workDir: string
  homeDir: string
  logsDir: string
  /** 群聊记录（所有 bot 共用一份，导演也读它）：默认 ~/.config/claude-dsh-console/group_transcripts（两边导演共读的中立目录），
   *  gateway.groups_dir 可改（测试用） */
  groupsDir: string
  /** 导演用的共享目录（各 bot 私聊的"刚聊过"标记等） */
  directorDir: string
  mediaDir: string
  harnessDir: string
  credentialsPath: string
  apiPort: number
  brain: Brain
  gw: GatewayOpts
}

export class ConfigError extends Error {
  override name = 'ConfigError'
}

export function expandHome(p: string): string {
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

export function rootDir(env: Record<string, string | undefined> = process.env): string {
  return resolve(expandHome(env.DSH_BOT_HOME || join(homedir(), '.dsh-bot')))
}

function num(v: unknown, def: number, name: string): number {
  if (v === undefined || v === null || v === '') return def
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) throw new ConfigError(`${name} 必须是非负数字`)
  return n
}

function str(v: unknown, def: string): string {
  return typeof v === 'string' && v.trim() ? v.trim() : def
}

const EFFORTS: Effort[] = ['off', 'low', 'high', 'max']

/**
 * selfProviders：<根>/providers.json 里合格的自建供应商名字。配置文件里直接写自建名当 brain.provider 也放行
 * （运行时会把它并进 dsh 路由），其它不在 routes 里的名字照旧当作配置错误
 */
export function parseBrain(raw: unknown, selfProviders: Iterable<string> = []): Brain {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const routesRaw = (b.routes && typeof b.routes === 'object' ? b.routes : {}) as Record<string, unknown>
  const routes: Record<string, Route> = {}
  for (const [name, r] of Object.entries(routesRaw)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new ConfigError(`brain.routes 的路由名只能用小写字母、数字和连字符：${name}`)
    if (name === 'deepseek-official') throw new ConfigError('brain.routes 不能叫 deepseek-official（这是 dsh 自带的路由名）')
    const o = (r ?? {}) as Record<string, unknown>
    const models = Array.isArray(o.models) ? o.models : []
    if (typeof o.api !== 'string' || typeof o.baseURL !== 'string' || models.length === 0) {
      throw new ConfigError(`brain.routes.${name} 需要 api、baseURL 和至少一个 models 条目`)
    }
    for (const m of models) if (!m || typeof (m as RouteModel).id !== 'string') throw new ConfigError(`brain.routes.${name}.models 每项都要有 id`)
    routes[name] = { ...(o as Route), models: models as RouteModel[] }
  }
  const provider = str(b.provider, 'deepseek-official')
  const selfNames = new Set([...selfProviders].map(normName))
  if (provider !== 'deepseek-official' && !routes[provider] && !selfNames.has(normName(provider))) {
    throw new ConfigError(`brain.provider 是 ${provider}，但 brain.routes 里没有这条路由`)
  }
  const effortRaw = b.reasoning_effort
  let reasoningEffort: Effort | undefined
  if (effortRaw !== undefined && effortRaw !== null) {
    const e = String(effortRaw) as Effort
    if (!EFFORTS.includes(e)) throw new ConfigError('brain.reasoning_effort 只能是 off、low、high、max')
    reasoningEffort = e
  }
  const max = num(b.max_input_tokens, 0, 'brain.max_input_tokens')
  return {
    provider,
    model: str(b.model, 'deepseek-flash'),
    reasoningEffort,
    maxInputTokens: max > 0 ? max : undefined,
    routes,
    emergencyCompaction: b.emergency_compaction === true,
    chosenAt: typeof b.chosen_at === 'string' && b.chosen_at ? b.chosen_at : undefined,
  }
}

function parseGateway(raw: unknown, access: Access | null): GatewayOpts {
  const g = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const owners = Array.isArray(g.owners) ? g.owners.map(String).filter(Boolean)
    : access?.allowFrom?.[0] ? [String(access.allowFrom[0])] : []
  // 用户 2026-10-27 定：180 秒改 300 秒。32 次卡死里有 9 次是「生图或回复成功后模型不结束回合」，最坏是生图成功但回复没发出；多等 2 分钟给模型收尾。告警阈值（60 秒）不变。
  const stallCancelMs = num(g.turn_stall_cancel_ms, 300_000, 'gateway.turn_stall_cancel_ms')
  const backoff = Array.isArray(g.retry_backoff_ms) ? g.retry_backoff_ms.map((v, i) => num(v, 0, `gateway.retry_backoff_ms[${i}]`)) : [5_000, 20_000]
  const cmd = Array.isArray(g.dsh_command) && g.dsh_command.length > 0 ? g.dsh_command.map(String) : undefined
  const level = str(g.log_level, 'info')
  if (!['debug', 'info', 'warn', 'error'].includes(level)) throw new ConfigError('gateway.log_level 只能是 debug、info、warn、error')
  return {
    timezone: str(g.timezone, 'Asia/Shanghai'),
    owners,
    // 合并窗口的默认值就是用户 2026-10-27 定的口径：纯滑动、8 秒静默、无总上限。
    // 新建 bot 不写 gateway 段时要落到这里，不能沿用历史的 5s/12s（真机上新建 bot 的合并窗口会不对）。
    burstWindowMs: num(g.burst_window_ms, 8_000, 'gateway.burst_window_ms'),
    burstMaxMs: num(g.burst_max_ms, 0, 'gateway.burst_max_ms'),
    maxConcurrentTurns: Math.max(1, num(g.max_concurrent_turns, 2, 'gateway.max_concurrent_turns')),
    stallCancelMs,
    stallWarnMs: num(g.turn_stall_warn_ms, Math.min(60_000, stallCancelMs), 'gateway.turn_stall_warn_ms'),
    maxTurnRetries: num(g.max_turn_retries, 2, 'gateway.max_turn_retries'),
    seedRecentChars: num(g.seed_recent_chars, 12_000, 'gateway.seed_recent_chars'),
    rollRatio: Math.min(0.95, Math.max(0.1, num(g.roll_ratio, 0.8, 'gateway.roll_ratio'))),
    memoryMaxChars: num(g.memory_max_chars, 20_000, 'gateway.memory_max_chars'),
    summaryTimeoutMs: num(g.summary_timeout_ms, 180_000, 'gateway.summary_timeout_ms'),
    summarySourceMaxChars: num(g.summary_source_max_chars, 60_000, 'gateway.summary_source_max_chars'),
    retryBackoffMs: backoff.length ? backoff : [0],
    maxSendWaitMs: num(g.max_send_wait_ms, 10_000, 'gateway.max_send_wait_ms'),
    telegramApi: str(g.telegram_api, 'https://api.telegram.org').replace(/\/+$/, ''),
    pollTimeoutS: num(g.poll_timeout_s, 25, 'gateway.poll_timeout_s'),
    dshCommand: cmd,
    commitPollMs: num(g.commit_poll_ms, 30_000, 'gateway.commit_poll_ms'),
    commitRetryMs: Array.isArray(g.commit_retry_ms) ? g.commit_retry_ms.map((v, i) => num(v, 0, `gateway.commit_retry_ms[${i}]`)) : [5 * 60_000, 15 * 60_000],
    hangTickMs: num(g.hang_tick_ms, 60_000, 'gateway.hang_tick_ms'),
    voiceBridgeUrl: str(g.voice_bridge_url, 'http://127.0.0.1:7788'),
    imageProvider: str(g.image_provider, 'novelai'),
    imageSkillDir: typeof g.image_skill_dir === 'string' && g.image_skill_dir ? g.image_skill_dir : undefined,
    comfyuiSkillDir: typeof g.comfyui_skill_dir === 'string' && g.comfyui_skill_dir ? g.comfyui_skill_dir : undefined,
    globalCfg: typeof g.global_cfg === 'string' && g.global_cfg ? g.global_cfg : undefined,
    imageDirs: Array.isArray(g.image_dirs) ? g.image_dirs.map(String) : ['~/resource/media'],
    sharedMediaDir: resolve(expandHome(str(g.sharedMediaDir ?? g.shared_media_dir, join(homedir(), 'resource', 'media')))),
    claudeMediaRoot: resolve(expandHome(str(g.claudeMediaRoot ?? g.claude_media_root, join(homedir(), '.claude', 'channels', 'media')))),
    botlifeDb: typeof g.botlife_db === 'string' && g.botlife_db ? g.botlife_db : undefined,
    situationTtlMs: num(g.situation_ttl_ms, 5 * 60_000, 'gateway.situation_ttl_ms'),
    replyReturnMs: num(g.reply_return_ms, 45_000, 'gateway.reply_return_ms'),
    imageWaitMs: msNum(g.image_wait_ms, 10_000, 'gateway.image_wait_ms', 0, 600_000),
    situationCmd: Array.isArray(g.situation_cmd) && g.situation_cmd.length > 0 ? g.situation_cmd.map(String) : undefined,
    logLevel: level as GatewayOpts['logLevel'],
    logMaxBytes: num(g.log_max_bytes, 10 * 1024 * 1024, 'gateway.log_max_bytes'),
    logKeep: num(g.log_keep, 5, 'gateway.log_keep'),
    configPollMs: num(g.config_poll_ms, 5_000, 'gateway.config_poll_ms'),
    heartbeatMs: num(g.heartbeat_ms, 10_000, 'gateway.heartbeat_ms'),
    probeMs: num(g.probe_ms, 60_000, 'gateway.probe_ms'),
    wizardTimeoutMs: msNum(g.wizard_timeout_ms, 600_000, 'gateway.wizard_timeout_ms', 1_000, 86_400_000),
    lateSecretWindowMs: msNum(g.late_secret_window_ms, 600_000, 'gateway.late_secret_window_ms', 1_000, 86_400_000),
    providerLockWaitMs: msNum(g.provider_lock_wait_ms, 10_000, 'gateway.provider_lock_wait_ms', 100, 60_000),
    modelFetchTimeoutMs: msNum(g.model_fetch_timeout_ms, 15_000, 'gateway.model_fetch_timeout_ms', 1_000, 120_000),
    providerKeyGraceMs: msNum(g.provider_key_grace_ms, 600_000, 'gateway.provider_key_grace_ms', 0, 86_400_000),
    providerSwitchSummaryMs: msNum(g.provider_switch_summary_ms, 30_000, 'gateway.provider_switch_summary_ms', 1_000, 600_000),
    lastUserDir: resolve(expandHome(str(g.last_user_dir, join(homedir(), '.config', 'claude-dsh-console', 'shared', 'last-user')))),
    groupsRotateBytes: num(g.groups_rotate_bytes, 5 * 1024 * 1024, 'gateway.groups_rotate_bytes'),
    groupTurnTtlMs: msNum(g.group_turn_ttl_ms, 90_000, 'gateway.group_turn_ttl_ms', 100, 3_600_000),
    // outage-delivery：不写就按长轮询超时算（linkStaleAfterMs），写了最小 1000，免得误判不通把发送拦死
    linkDownAfterMs: g.link_down_after_ms === undefined || g.link_down_after_ms === null || g.link_down_after_ms === '' ? null
      : msNum(g.link_down_after_ms, 0, 'gateway.link_down_after_ms', 1_000, 86_400_000),
    outageResendDelayMs: msNum(g.outage_resend_delay_ms, 30_000, 'gateway.outage_resend_delay_ms', 0, 86_400_000),
    stopWaitMs: msNum(g.stop_wait_ms, 10_000, 'gateway.stop_wait_ms', 0, 15_000),
  }
}

/** 群聊记录目录（写法同 gateway.last_user_dir） */
function groupsDirOf(raw: unknown): string {
  const g = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return resolve(expandHome(str(g.groups_dir, join(homedir(), '.config', 'claude-dsh-console', 'group_transcripts'))))
}

/** 带范围校验的毫秒配置（INTERFACE 3.13.4）：不是整数或超出范围 → 启动时报配置错误 */
function msNum(v: unknown, def: number, name: string, min: number, max: number): number {
  if (v === undefined || v === null || v === '') return def
  const n = Number(v)
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} 必须是 ${min} 到 ${max} 之间的整数`)
  return n
}

export function readYaml(path: string): Record<string, unknown> {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch { throw new ConfigError(`读不了配置文件 ${path}`) }
  let data: unknown
  try { data = Bun.YAML.parse(text) } catch (e) { throw new ConfigError(`配置文件 ${path} 不是合法的 YAML：${(e as Error).message?.slice(0, 120)}`) }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ConfigError(`配置文件 ${path} 的顶层必须是键值表`)
  return data as Record<string, unknown>
}

export function loadBotConfig(configPath: string, env: Record<string, string | undefined> = process.env): BotConfig {
  const abs = resolve(configPath)
  const y = readYaml(abs)
  const id = str(y.id, '')
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new ConfigError('配置里的 id 只能用字母、数字、下划线和连字符')
  const root = rootDir(env)
  const botDir = join(root, 'bots', id)
  const channelRaw = str(y.bot_channel_path, join(botDir, 'channel'))
  const channelDir = resolve(expandHome(channelRaw))
  const access = readAccess(channelDir)
  const harnessRaw = env.DSH_BOT_HARNESS || join(root, 'harness')
  const cfg: BotConfig = {
    id,
    lifeId: str(y.life_id, '') || (typeof y.life_config === 'string' && y.life_config.trim() ? basename(y.life_config.trim()).replace(/\.ya?ml$/i, '') : id),
    displayName: str(y.display_name, id),
    configPath: abs,
    root,
    botDir,
    channelDir,
    memoryDir: join(channelDir, 'memory'),
    stateDir: join(botDir, 'state'),
    dshHome: join(botDir, 'dsh-home'),
    workDir: join(botDir, 'work'),
    homeDir: join(botDir, 'home'),
    logsDir: join(botDir, 'logs'),
    groupsDir: groupsDirOf(y.gateway),
    directorDir: join(root, 'director'),
    mediaDir: join(botDir, 'media'),
    harnessDir: resolve(expandHome(harnessRaw)),
    credentialsPath: join(root, 'credentials.yaml'),
    apiPort: num(y.dispatcher_port, 17801, 'dispatcher_port'),
    brain: parseBrain(y.brain, selfProviderNames(root)),
    gw: parseGateway(y.gateway, access),
  }
  if (!isAbsolute(cfg.channelDir)) throw new ConfigError('bot_channel_path 必须是绝对路径或以 ~ 开头')
  return cfg
}

/** <根>/providers.json 里合格的自建供应商名字；读不了或文件坏就当没有（自建没写好不该拦住网关启动） */
export function selfProviderNames(root: string): string[] {
  try { return Object.keys(readProviders(providersPath(root)).valid) } catch { return [] }
}

/** 只重读 brain 段（换模型用）。读失败返回 null，由调用方保留旧值并记警告。 */
export function reloadBrain(configPath: string, selfProviders: Iterable<string> = []): Brain | null {
  try { return parseBrain(readYaml(configPath).brain, selfProviders) } catch { return null }
}

// ─── access.json（格式与旧系统完全相同） ───

export type GroupPolicy = {
  requireMention?: boolean
  allowFrom?: string[]
  selfAliases?: string[]
  otherBotUsernames?: string[]
  otherBotAliases?: string[]
}

export type Access = {
  dmPolicy: 'pairing' | 'allowlist' | 'disabled'
  allowFrom: string[]
  groups: Record<string, GroupPolicy>
  mentionPatterns?: string[]
  splitOnParagraph?: boolean
  paragraphDelay?: number
  textChunkLimit?: number
  chunkMode?: 'length' | 'newline'
  replyToMode?: 'first' | 'all' | 'off'
  /** Fish Audio 的音色 id；没有就不能发语音（降级成文字） */
  voiceId?: string
  /** 语音桥的合成模型（约定 v0.8 B.3）；没有就不带，由语音桥按全局设置 */
  voiceModel?: string
  /** 文字气泡用的语言（约定 v0.9 5.14）；没有按「简体中文」。可能是手改的不合规值，用前过 effectiveLanguages */
  textLanguage?: string
  /** voice_text 用的语言；没有跟文字语言 */
  voiceLanguage?: string
}

export function readAccess(channelDir: string): Access | null {
  const p = join(channelDir, 'access.json')
  if (!existsSync(p)) return null
  try {
    const o = JSON.parse(readFileSync(p, 'utf8')) as Partial<Access>
    return {
      ...o,
      dmPolicy: o.dmPolicy ?? 'allowlist',
      allowFrom: (o.allowFrom ?? []).map(String),
      groups: o.groups ?? {},
    }
  } catch {
    return null
  }
}

/**
 * 每次用时重读（和旧系统一样支持热改）。
 * 文件不存在 → 全部拒绝；文件在但读坏了 → 沿用本进程上次成功读到的白名单
 * （配置损坏不该把已经放行的人踢掉，也不会放陌生人进来）；从没读成功过 → 全部拒绝。
 * 沿用旧名单时回调 reporter（main 接到日志上并限频），不让配置损坏静默发生。
 */
const lastGoodAccess = new Map<string, Access>()
let accessFallbackReporter: ((channelDir: string) => void) | null = null

/** main 启动时接入日志；传 null 取消。调用频率由 loadAccess 决定（每次读坏都会调一次，建议调用方限频） */
export function setAccessFallbackReporter(fn: ((channelDir: string) => void) | null): void {
  accessFallbackReporter = fn
}

export function loadAccess(channelDir: string): Access {
  if (!existsSync(join(channelDir, 'access.json'))) return { dmPolicy: 'disabled', allowFrom: [], groups: {} }
  const a = readAccess(channelDir)
  if (a) { lastGoodAccess.set(channelDir, a); return a }
  const fallback = lastGoodAccess.get(channelDir)
  if (fallback) accessFallbackReporter?.(channelDir)
  return fallback ?? { dmPolicy: 'disabled', allowFrom: [], groups: {} }
}

/** 跨聊天发送的目标：chatId 是实际要发的编号，kind 决定是否写群记录 */
export type RegisteredChat = { chatId: string; kind: 'group' | 'dm' }

/**
 * 在 access.json 的登记表里找 raw 对应的聊天（raw 由调用方 trim、验过格式）。
 * 只做首尾 trim 后逐 UTF-16 码元相等，不做大小写折叠、前缀、数值归一；未登记返回 null。
 * 返回的 chatId 是校验过的规范形态（trim 后），发送与落盘都用它——校验用哪个值、
 * 使用就必须是同一个值，不能让配置里的原始键（可能带空白）进入发送路径。
 */
export function registeredChatTarget(access: Pick<Access, 'allowFrom' | 'groups'>, raw: string): RegisteredChat | null {
  const t = raw.trim()
  if (!t) return null
  if (t.startsWith('-')) {
    for (const key of Object.keys(access.groups)) if (key.trim() === t) return { chatId: t, kind: 'group' }
    return null
  }
  for (const entry of access.allowFrom) {
    const s = String(entry).trim()
    if (s === t) return { chatId: t, kind: 'dm' }
  }
  return null
}

// ─── Telegram 令牌：频道目录的 .env（与旧系统相同），找不到才看环境变量 ───

export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = line.replace(/^export\s+/, '').match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!m) continue
    let v = m[2]!.trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    out[m[1]!] = v
  }
  return out
}

export function readTelegramToken(channelDir: string, env: Record<string, string | undefined> = process.env): string {
  const p = join(channelDir, '.env')
  if (existsSync(p)) {
    const v = parseDotenv(readFileSync(p, 'utf8')).TELEGRAM_BOT_TOKEN
    if (v) return v.trim()
  }
  const v = env.TELEGRAM_BOT_TOKEN?.trim()
  if (v) return v
  throw new ConfigError(`找不到 Telegram 令牌：请在 ${p} 里写 TELEGRAM_BOT_TOKEN=...`)
}

/** 凭据文件权限检查（dsh 自己也会拒绝 600 以外的权限，这里提前给一句看得懂的提示）。Windows 没有可检查的权限位，跳过。 */
export function checkCredentialsFile(path: string): string | null {
  if (!existsSync(path)) return `没有凭据文件 ${path}。请按安装说明创建它（权限 600），在 refs 下写 DEEPSEEK_API_KEY`
  if (process.platform === 'win32') return null
  const mode = statSync(path).mode & 0o777
  if (mode & 0o077) return `凭据文件 ${path} 的权限是 ${mode.toString(8)}，其他用户能读。请运行：chmod 600 ${path}`
  return null
}
