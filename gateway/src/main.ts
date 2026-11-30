// 网关入口：bun src/main.ts --config configs/<bot>.yml
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { ApiServer } from './api/server'
import { checkCredentialsFile, ConfigError, loadAccess, loadBotConfig, readTelegramToken, setAccessFallbackReporter, type BotConfig } from './config'
import { DshProcess, isAlive, processCommandLine } from './dsh/process'
import { Engine } from './engine/engine'
import { GroupTranscript } from './group/transcript'
import { Ledger } from './ledger'
import { Logger, registerSecret, safeError } from './log'
import { collectSharedDirs, fetchGroupPhoto } from './media/media'
import { McpServer } from './mcp/server'
import { linkStaleAfterMs, TelegramApi, type TgUser } from './telegram/api'
import { isGroupChat } from './telegram/inbound'
import { GroupsSeen } from './telegram/groups_seen'
import { Poller } from './telegram/poller'
import { Sender } from './telegram/sender'
import { addNoProxyHosts, ensureSecretFile, sleep, writeAtomic, writeLastUser } from './util'
import { fetchModels, probeModel } from './providers/models'
import { ProviderService } from './providers/service'
import { ProviderCommands } from './providers/commands'
import { registerCredentialSecrets } from './providers/store'
import { Wizard } from './wizard/wizard'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

/** 同一个 bot 只允许一个网关在跑。锁文件里记 pid 和命令行特征，确认是我们的进程才算数。 */
async function takeGatewayLock(cfg: BotConfig): Promise<() => void> {
  const lock = join(cfg.stateDir, 'gateway.lock')
  if (existsSync(lock)) {
    try {
      const rec = JSON.parse(readFileSync(lock, 'utf8')) as { pid?: number; configArg?: string }
      const pid = Number(rec.pid)
      if (pid > 0 && pid !== process.pid && isAlive(pid)) {
        // 锁里记的是那个进程自己收到的 --config 参数原文，所以它的命令行里一定有这一串
        const cmd = await processCommandLine(pid)
        if (cmd && rec.configArg && cmd.includes('main.ts') && cmd.includes(rec.configArg)) throw new ConfigError(`这个 bot 的网关已经在运行（pid ${pid}）`)
      }
    } catch (e) {
      if (e instanceof ConfigError) throw e
    }
  }
  writeAtomic(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now(), config: cfg.configPath, configArg: arg('config') }))
  return () => { try { rmSync(lock, { force: true }) } catch {} }
}

async function main(): Promise<void> {
  const configPath = arg('config')
  if (!configPath) { process.stderr.write('用法：bun src/main.ts --config configs/<bot>.yml\n'); process.exit(2) }
  // 本机地址拉模型列表不绕代理（方案 3.7、D16）：保留原有 NO_PROXY 值，追加 127.0.0.1 / localhost / ::1
  addNoProxyHosts(process.env)
  const cfg = loadBotConfig(configPath)
  // bot 目录里有私密对话（账本、日志、dsh 会话），只给本用户读写
  mkdirSync(cfg.botDir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') chmodSync(cfg.botDir, 0o700)
  for (const d of [cfg.stateDir, cfg.dshHome, cfg.workDir, cfg.homeDir, cfg.logsDir, cfg.mediaDir]) mkdirSync(d, { recursive: true, mode: 0o700 })
  const log = new Logger({ dir: cfg.logsDir, level: cfg.gw.logLevel, console: process.env.DSH_BOT_LOG_CONSOLE === '1' || (process.stderr.isTTY === true && process.env.DSH_BOT_LOG_CONSOLE !== '0'), pretty: process.stderr.isTTY === true, maxBytes: cfg.gw.logMaxBytes, keep: cfg.gw.logKeep, bot: cfg.id })
  // access.json 读坏时沿用上次白名单（见 config.loadAccess）：每次读坏都回调，这里限频到每分钟一条，别刷屏
  {
    let lastAt = 0
    setAccessFallbackReporter(() => {
      if (Date.now() - lastAt < 60_000) return
      lastAt = Date.now()
      log.warn('access.fallback_to_last_good')
    })
  }

  const token = readTelegramToken(cfg.channelDir)
  registerSecret(token)
  const apiToken = ensureSecretFile(join(cfg.stateDir, 'api.key'))
  registerSecret(apiToken)
  if (!cfg.gw.dshCommand) {
    const credErr = checkCredentialsFile(cfg.credentialsPath)
    if (credErr) throw new ConfigError(credErr)
  }
  if (!existsSync(join(cfg.channelDir, 'CLAUDE.md'))) throw new ConfigError(`人设文件不存在：${join(cfg.channelDir, 'CLAUDE.md')}`)
  if (cfg.gw.owners.length === 0) log.warn('config.no_owner', { hint: 'access.json allowFrom is empty and gateway.owners not set; /clear and notices are disabled' })

  const releaseLock = await takeGatewayLock(cfg)
  const ledger = new Ledger(join(cfg.stateDir, 'ledger.sqlite'))
  const api = new TelegramApi(token, cfg.gw.telegramApi)
  // 线路判定的「久」与拉取报警同一个阈值（gateway.link_down_after_ms，缺省按长轮询超时算）
  api.link.staleAfterMs = linkStaleAfterMs(cfg.gw)
  // 能发出去的文件：网关的媒体目录（收到的、合成的语音）+ 生图结果目录
  const allowDirs = () => [cfg.mediaDir, ...cfg.gw.imageDirs.map(d => d.startsWith('~') ? join(homedir(), d.slice(1)) : d)]
  // 群聊记录：bot 自己在群里发出的话由自己记（Telegram 不把 bot 的消息投给别的 bot）
  let me: TgUser | null = null
  const transcript = new GroupTranscript(cfg.groupsDir, () => ({ id: me?.id ?? 0, username: me?.username ?? '', name: me?.first_name ?? cfg.displayName }), log, () => cfg.gw.groupsRotateBytes)
  // 群图自取的落盘目录：必须在收集读白名单之前建好（白名单启动时冻结），否则第一张图要重启才可读。
  // 只入 read，不入 write / 发送白名单。
  const groupMediaDir = join(cfg.botDir, 'group-media', 'telegram-group')
  mkdirSync(groupMediaDir, { recursive: true, mode: 0o700 })
  // 软链不会被收进读白名单（realDirNoLink 只收真目录），图会写进链接目标却永远读不到——启动时说一声
  try { if (lstatSync(groupMediaDir).isSymbolicLink()) log.warn('group_media.symlink_dir') } catch {}
  // 群聊共享图：写侧只认 sharedMediaDir；读侧目录已在启动时展开并冻结（之后新目录要重启）
  const sharedDirs = collectSharedDirs({ sharedMediaDir: cfg.gw.sharedMediaDir, claudeMediaRoot: cfg.gw.claudeMediaRoot, ownGroupMediaDir: groupMediaDir })
  const sender = new Sender(api, ledger, log, {
    allowDirs, maxSendWaitMs: cfg.gw.maxSendWaitMs, access: () => loadAccess(cfg.channelDir),
    shareDirs: () => sharedDirs.write,
    onSent: (chatId, messageId, text, at, photos, logChat) => { if (isGroupChat(chatId)) transcript.sent(chatId, messageId, text, at, photos?.[0], logChat) },
  })
  const dsh = new DshProcess(log)
  let engine: Engine | null = null
  const mcp = new McpServer(Engine.tools(() => engine!), segId => {
    const s = ledger.segment(segId)
    return s ? { chatId: s.chat_id, token: s.mcp_token } : null
  }, log, name => engine?.toolVisible(name) ?? true)
  mcp.start()
  engine = new Engine(cfg, ledger, log, api, sender, dsh, mcp)

  // 自建供应商：ProviderService（读写 <根>/providers.json + 凭据）+ ProviderCommands（/provider add、refresh）。
  // 拉模型列表在锁外、写入在锁内；写完通知 Engine 立刻重算路由（方案 1.1、Q1）。依赖单向，Engine 不 import 这两个。
  const service = new ProviderService({
    root: cfg.root, credentialsPath: cfg.credentialsPath, log,
    fetchModels: req => fetchModels(req, { timeoutMs: cfg.gw.modelFetchTimeoutMs }),
    probeModel: req => probeModel(req, { timeoutMs: cfg.gw.modelFetchTimeoutMs }),
    lockWaitMs: cfg.gw.providerLockWaitMs, keyGraceMs: cfg.gw.providerKeyGraceMs,
    configRouteKeys: () => Object.values(cfg.brain.routes).map(r => r.apiKeyEnv).filter((k): k is string => !!k),
    onChanged: () => engine!.reloadProvidersNow(),
  })
  // 按钮引导（/provider、/model 无参）：接走主人的私聊消息与按钮回调；先 recover 再拉更新（方案 3.3.5）
  const wizard = new Wizard({
    api, ledger, log, root: cfg.root,
    isOwner: id => id !== null && cfg.gw.owners.includes(id),
    timeoutMs: cfg.gw.wizardTimeoutMs, lateSecretMs: cfg.gw.lateSecretWindowMs,
    modelFetchTimeoutMs: cfg.gw.modelFetchTimeoutMs, lockWaitMs: cfg.gw.providerLockWaitMs,
    service, engine: engine.wizardFacade(),
  })
  const commands = new ProviderCommands({
    service, api, log, root: cfg.root,
    isOwner: id => id !== null && cfg.gw.owners.includes(id),
    botUsername: () => engine!.botUsername,
    configRouteNames: () => Object.keys(cfg.brain.routes),
    reply: (chatId, text) => void sender.send({ chatId, turnId: null, callSeq: 0, text, kind: 'system' }).catch(() => {}),
    recordUpdate: updateId => { ledger.recordUpdate(updateId, null) },
    endWizardForAdd: (chatId: string) => wizard.endForAdd(chatId),
    engine: engine.wizardFacade(),
  })
  engine.providerCommand = (name, args, chatId) => name === 'remove' ? commands.runRemove(args, chatId) : commands.runRefresh(args)
  engine.onPoll = () => { void service.processPendingKeys().catch(e => log.warn('provider.key_removal_failed', { err: safeError(e) })) }
  // 凭据文件 refs 的全部值登记为机密（方案 3.11：启动时）
  registerCredentialSecrets(cfg.credentialsPath)

  for (let i = 0; !me; i++) {
    try { me = await api.getMe() } catch (e) {
      log.warn('telegram.get_me_failed', { err: safeError(e) })
      if (i >= 5) throw new ConfigError('连不上 Telegram（getMe 一直失败），检查网络或令牌')
      await sleep(2_000 * (i + 1))
    }
  }
  engine.botUsername = me.username ?? ''
  // BotFather 里的两项设置，给管理台"刚发现的群"用（约定 v1.1 5.20）
  engine.botCaps = { canReadAll: me.can_read_all_group_messages ?? null, canJoinGroups: me.can_join_groups ?? null }
  const groupsSeen = new GroupsSeen(join(cfg.stateDir, 'groups-seen.json'), () => loadAccess(cfg.channelDir).allowFrom.map(String), log)
  engine.groups = transcript
  // 群记录里能读的图片目录：启动时展开并冻结，之后新出现的目录要重启网关才生效
  engine.sharedReadDirs = sharedDirs.read
  // 导演按这个文件认出群里哪条是哪个 bot 说的
  writeAtomic(join(cfg.stateDir, 'bot.json'), JSON.stringify({ id: me.id, username: me.username ?? '', name: cfg.displayName }))
  log.info('gateway.starting', { bot: cfg.id, telegram_bot: me.username ?? null, pid: process.pid })

  // 群图自取（v1.4）：带图消息在写群记录之前下载，图和消息写成同一行；
  // 最长等 5 秒（与 claude 侧对齐），超时/失败照样写这一行（不带 image_path）。
  const GROUP_PHOTO_WAIT_MS = 5_000

  const poller = new Poller(api, ledger, log, {
    channelDir: cfg.channelDir, botId: me.id, pollTimeoutS: cfg.gw.pollTimeoutS,
    onInbound: chatId => engine!.onInbound(chatId),
    onFatal: why => { log.error('gateway.fatal', { why }); void shutdown(1) },
    // /provider add 含密钥：在闸门之前接走（方案 3.6）
    interceptBeforeGate: (msg, updateId) => commands.interceptBeforeGate(msg, updateId),
    // 引导：闸门放行后、入账之前接走（方案 3.3.1）；按钮回调交给引导
    intercept: (msg, updateId) => wizard.intercept(msg, updateId),
    onCallback: cq => wizard.onCallback(cq),
    onMyChatMember: u => groupsSeen.onMember(u),
    groupsOn: () => engine?.features.groups ?? true,
    onGroupDropped: m => groupsSeen.onDropped(m),
    onHumanMessage: async (msg, observed) => {
      if (observed) {
        // v1.4（约定第 22 节）：一条消息一行；带图的先下载再写，图和消息同一行。
        // poller 会 await 这个回调——串行保证「写入顺序 == 消息顺序」，否则晚到的带图行
        // 会被导演按 ts 判成旧消息、永久跳过。
        if (isGroupChat(msg.chat.id) && msg.photo?.length) {
          let path: string | undefined
          try {
            const r = await Promise.race([
              fetchGroupPhoto({ api, msg, dir: groupMediaDir }),
              sleep(GROUP_PHOTO_WAIT_MS).then(() => ({ ok: false as const, reason: 'timeout' as const })),
            ])
            if (r.ok) path = r.path
            else log.warn('group_photo.failed', { chat: String(msg.chat.id), message_id: msg.message_id, reason: r.reason })
          } catch {
            // 兜底：任何意外都不外抛，照样写这一行（无图）
            log.warn('group_photo.failed', { chat: String(msg.chat.id), message_id: msg.message_id, reason: 'download_failed' })
          }
          transcript.observe(msg, path)
        } else {
          transcript.observe(msg)
        }
        return
      }
      // 主人私聊的"刚聊过"标记（INTERFACE-适配服务 10.5）：写中立目录，导演不点正在私聊的 bot 去群里说话。
      // 群里的、别人的私聊不记；写失败只记一条警告，不影响收消息
      if (isGroupChat(msg.chat.id) || !cfg.gw.owners.includes(String(msg.chat.id))) return
      try { writeLastUser(cfg.gw.lastUserDir, cfg.id) } catch (e) { log.warn('director.marker_failed', { err: safeError(e) }) }
    },
  })
  engine.healthSource = () => ({ pollLastOkAt: poller.health.lastOkAt, pollConflict: poller.health.conflict, pollError: poller.health.lastError })
  const apiServer = new ApiServer({
    token: apiToken, port: cfg.apiPort, ledger, log, sender, channelDir: cfg.channelDir, allowDirs,
    health: () => engine!.health(engine!.healthSource!()),
    onInbound: chatId => engine!.onInbound(chatId),
    callPromises: (chatId, lines) => engine!.commitments.fromCall(chatId, lines),
    model: { info: () => engine!.modelInfo(), set: spec => engine!.modelSet(spec) },
    // 自建供应商（方案 3.8 与管理台 UI 批的 3.1 到 3.5）：views 现读 providers.json；写操作与刷新都走 ProviderCommands
    // （与 Telegram 同一套存储、同一把锁、同一套校验），ApiServer 只做 HTTP 转发
    provider: {
      views: () => engine!.providerViews(),
      refresh: (name, o) => commands.apiRefresh(name, o),
      preview: name => commands.apiPreview(name),
      test: name => commands.apiTest(name),
      detail: () => commands.apiDetail(),
      save: body => commands.apiSave(body),
      remove: body => commands.apiRemove(body?.name),
      model: body => commands.apiModelEdit(body),
      effortGet: () => commands.apiEffortGet(),
      effortSet: body => commands.apiEffortSet(body),
    },
  })
  apiServer.start()
  engine.start()
  wizard.recover() // 先从账本恢复引导与防护窗口，再开始拉 Telegram 更新（方案 3.3.5）
  wizard.start()
  poller.start()

  const heartbeatFile = join(cfg.stateDir, 'heartbeat')
  const beat = () => writeAtomic(heartbeatFile, JSON.stringify({ at: Date.now(), pid: process.pid }))
  beat()
  const hb = setInterval(beat, cfg.gw.heartbeatMs)

  let shuttingDown = false
  async function shutdown(code: number): Promise<void> {
    if (shuttingDown) return
    shuttingDown = true
    log.info('gateway.stopping')
    engine!.beginStop()
    clearInterval(hb)
    wizard.stop()
    await poller.stop()
    await engine!.stop()
    // 等到点仍没结束的轮在关账本前收尾（规则同启动补救），否则停用期间一直挂着"进行中"
    try {
      const rep = engine!.settleOnStop()
      log.info('shutdown.settled', { crashed: rep.crashedTurns.length, aborted: rep.abortedTurns.length, requeued: rep.requeued.length, settled: rep.settled.length, abandoned_segments: rep.abandonedSegments.length, ambiguous_outbound: rep.ambiguousOutbound.length })
    } catch (e) {
      log.error('shutdown.settle_failed', { err: safeError(e) })
    }
    await apiServer.stop()
    await mcp.stop()
    ledger.close()
    releaseLock()
    log.info('gateway.stopped')
    process.exit(code)
  }
  process.on('SIGINT', () => void shutdown(0))
  process.on('SIGTERM', () => void shutdown(0))
  log.info('gateway.ready', { api_port: apiServer.port, mcp_port: mcp.port })
  // Python 周边（主动消息、朋友圈通知、电话回顾）从这里找网关的端口；口令在同目录的 api.key
  writeAtomic(join(cfg.stateDir, 'api.port'), String(apiServer.port))
  if (process.env.DSH_BOT_READY_FILE) writeAtomic(process.env.DSH_BOT_READY_FILE, JSON.stringify({ api_port: apiServer.port, pid: process.pid }))
}

main().catch(e => {
  const msg = e instanceof ConfigError ? e.message : safeError(e)
  process.stderr.write(`dsh-bot 网关启动失败：${msg}\n`)
  process.exit(1)
})
