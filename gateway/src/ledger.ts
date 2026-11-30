// 送达账本：唯一的真相来源。收到的每条消息、送进模型的每一轮、发给用户的每一段，都先记账再动作。
// 用 bun 自带的 sqlite，不引入第三方依赖。Python 周边脚本只读这个文件。
import { Database } from 'bun:sqlite'
import { mkdirSync, readFileSync } from 'fs'
import { dirname, join } from 'path'

export type InboundKind = 'user' | 'synthetic' | 'command'
/**
 * held：只当上下文收下、不排队不开轮的合成消息（电话记录，/v1/inject_context）。下一次这个私聊有一轮时由 runBatch 取出拼进提示，
 * 交出后改 done，过期或被挤掉改 dropped。读 inbound 的查询都按 pending/in_turn 或 kind='user' 筛，天然不选中它（voicecall-dsh 方案 ①.8）。
 */
export type InboundState = 'pending' | 'in_turn' | 'held' | 'done' | 'dropped' | 'dead'
export type TurnKind = 'message' | 'retry' | 'nudge' | 'summary'
export type TurnState = 'preparing' | 'sent' | 'ok' | 'error' | 'cancelled' | 'crashed' | 'aborted'
export type SegmentState = 'active' | 'closed' | 'abandoned'
/** unsent：线路已确认不通、请求根本没发出（outage-delivery D3），肯定没送达，补发不会重复。现有读取处只认 sent/ambiguous，它不会被当成已送达 */
export type OutboundState = 'pending' | 'sent' | 'failed' | 'ambiguous' | 'unsent'
export type OutboundKind = 'text' | 'photo' | 'document' | 'animation' | 'sticker' | 'reaction' | 'system' | 'api'

export type InboundRow = {
  id: number
  ukey: string
  chat_id: string
  kind: InboundKind
  tg_message_id: number | null
  sender_id: string | null
  sender_name: string | null
  text: string
  meta: string | null
  ts: number
  received_at: number
  state: InboundState
  turn_id: number | null
  attempts: number
  note: string | null
}

export type SegmentRow = {
  id: number
  chat_id: string
  session_id: string | null
  mcp_token: string
  state: SegmentState
  created_at: number
  closed_at: number | null
  last_used_at: number | null
  used_tokens: number | null
  window: number | null
  model: string | null
  needs_seed: number
  summary: string | null
  close_reason: string | null
  memory_seen: number
  /** 开这个会话时系统提示词（人设 + 运行规则 + dsh 版本）的指纹 */
  prompt_key: string | null
}

export type CommitmentState = 'pending' | 'firing' | 'done' | 'failed' | 'cancelled'
export type CommitmentRow = {
  id: number
  chat_id: string
  text: string
  quote: string | null
  when_text: string | null
  due_at: number
  next_at: number
  state: CommitmentState
  source: 'tool' | 'auto' | 'call'
  attempts: number
  inbound_id: number | null
  created_at: number
  closed_at: number | null
  note: string | null
  /** 每天重复："daily HH:MM"（一天里的时间点）；空 = 一次性 */
  repeat_rule: string | null
}

export type TurnRow = {
  id: number
  root_id: number
  chat_id: string
  segment_id: number
  kind: TurnKind
  attempt: number
  state: TurnState
  inbound_ids: string
  started_at: number
  sent_at: number | null
  ended_at: number | null
  stop_reason: string | null
  error: string | null
  silent: number
  silent_reason: string | null
  used_tokens: number | null
}

export type OutboundRow = {
  id: number
  okey: string | null
  chat_id: string
  turn_id: number | null
  part: number
  kind: OutboundKind
  text: string | null
  file: string | null
  reply_to: number | null
  of_parts: number | null
  state: OutboundState
  tg_message_id: number | null
  error: string | null
  created_at: number
  sent_at: number | null
}

/** 没发出的一段，带它所在那串回合的来源（各条消息 meta.source，去重）和补发轮次（meta.round 的最大值，没有为 0） */
export type UnsentRow = OutboundRow & { root_id: number; sources: string[]; round: number }

/** 算"送达/没发出"的内容段（与 deliveredInChain 一致；表情回应、系统通知不算） */
const CONTENT_KINDS = "('text','photo','document','animation','sticker')"

export type TranscriptEntry = { who: 'user' | 'bot'; ts: number; text: string; senderName?: string | null }

/** 表结构放在单独的 .sql 文件里，Python 周边的测试也读同一份 */
const SCHEMA = readFileSync(join(import.meta.dir, 'ledger-schema.sql'), 'utf8')

export const SCHEMA_VERSION = 4

export type NewInbound = {
  ukey: string
  chatId: string
  kind: InboundKind
  tgMessageId?: number | null
  senderId?: string | null
  senderName?: string | null
  text: string
  meta?: Record<string, unknown> | null
  ts: number
  state?: InboundState
  note?: string | null
}

export type RecoveryReport = { crashedTurns: number[]; abortedTurns: number[]; requeued: number[]; settled: number[]; abandonedSegments: number[]; ambiguousOutbound: number[] }

export class Ledger {
  readonly db: Database
  now: () => number = () => Date.now()

  constructor(readonly path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path, { create: true, strict: true })
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = FULL')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec(SCHEMA)
    this.migrate()
  }

  close(): void { this.db.close() }

  // ─── 承诺 ───

  addCommitment(c: { chatId: string; text: string; quote?: string | null; whenText?: string | null; dueAt: number; source: CommitmentRow['source']; repeatRule?: string | null }): CommitmentRow {
    const r = this.db.query(`INSERT INTO commitments (chat_id, text, quote, when_text, due_at, next_at, state, source, created_at, repeat_rule) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
      .run(c.chatId, c.text, c.quote ?? null, c.whenText ?? null, c.dueAt, c.dueAt, c.source, this.now(), c.repeatRule ?? null)
    return this.commitment(Number(r.lastInsertRowid))!
  }
  commitment(id: number): CommitmentRow | null {
    return this.db.query<CommitmentRow, [number]>('SELECT * FROM commitments WHERE id = ?').get(id)
  }
  openCommitments(chatId: string): CommitmentRow[] {
    return this.db.query<CommitmentRow, [string]>(`SELECT * FROM commitments WHERE chat_id = ? AND state IN ('pending', 'firing') ORDER BY due_at`).all(chatId)
  }
  commitmentsInState(state: CommitmentState, nextBefore = Number.MAX_SAFE_INTEGER): CommitmentRow[] {
    return this.db.query<CommitmentRow, [string, number]>('SELECT * FROM commitments WHERE state = ? AND next_at <= ? ORDER BY next_at').all(state, nextBefore)
  }
  updateCommitment(id: number, f: Partial<Pick<CommitmentRow, 'state' | 'due_at' | 'next_at' | 'attempts' | 'inbound_id' | 'note'>>): void {
    const keys = Object.keys(f) as (keyof typeof f)[]
    if (keys.length === 0) return
    const closing = f.state && ['done', 'failed', 'cancelled'].includes(f.state)
    this.db.query(`UPDATE commitments SET ${keys.map(k => `${k} = ?`).join(', ')}${closing ? ', closed_at = ?' : ''} WHERE id = ?`)
      .run(...keys.map(k => f[k] ?? null), ...(closing ? [this.now()] : []), id)
  }
  commitmentsCreatedSince(chatId: string, since: number, source: CommitmentRow['source']): number {
    return (this.db.query<{ n: number }, [string, number, string]>('SELECT COUNT(*) AS n FROM commitments WHERE chat_id = ? AND created_at >= ? AND source = ?').get(chatId, since, source))?.n ?? 0
  }
  hasCommitmentQuote(chatId: string, quote: string, since: number): boolean {
    return !!this.db.query('SELECT 1 FROM commitments WHERE chat_id = ? AND (quote = ? OR text = ?) AND created_at >= ? LIMIT 1').get(chatId, quote, quote, since)
  }
  /** 这条消息所在的那一轮（含补救）有没有真正送达的回复 */
  deliveredForInbound(inboundId: number): number {
    const root = this.db.query<{ root_id: number }, [number]>('SELECT t.root_id FROM inbound i JOIN turns t ON t.id = i.turn_id WHERE i.id = ?').get(inboundId)
    return root ? this.deliveredForRoot(root.root_id) : 0
  }
  /**
   * 这一串（含补救）真正送达的出站条数：sent/ambiguous，各种 kind 都算（含表情回应），不算 pending。
   * 约定结算（deliveredForInbound）和补发的约定过滤共用这一条，两处对"有没有送达"的判断不会分叉。
   */
  deliveredForRoot(rootId: number): number {
    return (this.db.query<{ n: number }, [number]>(`SELECT COUNT(*) AS n FROM outbound WHERE state IN ('sent', 'ambiguous') AND turn_id IN (
      SELECT id FROM turns WHERE root_id = ?)`).get(rootId))?.n ?? 0
  }
  /** 这个聊天 since 之后 bot 真正发出去的文字（兜底识别许诺用） */
  sentTextsSince(chatId: string, since: number): string[] {
    return this.db.query<{ text: string }, [string, number]>(`SELECT text FROM outbound WHERE chat_id = ? AND kind = 'text' AND state IN ('sent', 'ambiguous') AND turn_id IS NOT NULL AND created_at >= ? ORDER BY id`).all(chatId, since).map(r => r.text)
  }

  /**
   * 跨聊天近况（cross-chat-recap）用：某个聊天最近的双向文字，按时间升序、最后 limit 条。
   * 用户侧只算真实用户消息（kind='user'，不含系统合成的提示），bot 侧只算真正送达的文字
   * （kind='text' 排除 reaction 表情与系统通知，state='sent'，sent_at 为发送时刻）。
   * 没有文字的行（纯图片/贴纸）在 SQL 里就过滤掉，不能先 LIMIT 再丢——否则最近 20 条恰好
   * 都是图片时，更早的真实文字会被额度白白挤掉。
   * 每路查询各自兜底：失败就当那一侧没有行，不抛（近况是锦上添花，不能中断回合）。
   */
  recentChatRows(chatId: string, afterMs: number, limit: number): { ts: number; from: 'owner' | 'bot'; text: string }[] {
    if (limit <= 0) return []
    const query = (sql: string): { ts: number; text: string }[] => {
      try { return this.db.query<{ ts: number; text: string }, [string, number, number]>(sql).all(chatId, afterMs, limit) } catch { return [] }
    }
    const rows: { ts: number; from: 'owner' | 'bot'; text: string }[] = []
    // SQLite 的 trim() 只去半角空格，换行/制表符/全角空格会漏过来变成空行占额度，所以 JS 侧再兜一次
    // （`\s` 在 JS 里覆盖全角空格以外的所有空白；全角空格 U+3000 单独判）
    const blank = (s: string): boolean => !s.replace(/[\s\u3000]/g, '')
    for (const r of query(`SELECT ts, text FROM inbound WHERE chat_id = ? AND kind = 'user' AND ts > ? AND text IS NOT NULL AND trim(text) <> '' ORDER BY ts DESC, id DESC LIMIT ?`)) {
      if (blank(r.text)) continue
      rows.push({ ts: r.ts, from: 'owner', text: r.text })
    }
    for (const r of query(`SELECT sent_at AS ts, text FROM outbound WHERE chat_id = ? AND kind = 'text' AND state = 'sent' AND sent_at > ? AND text IS NOT NULL AND trim(text) <> '' ORDER BY sent_at DESC, id DESC LIMIT ?`)) {
      if (blank(r.text)) continue
      rows.push({ ts: r.ts, from: 'bot', text: r.text })
    }
    return rows.sort((a, b) => a.ts - b.ts).slice(-limit)
  }

  /** 老账本补列（只加不删） */
  private migrate(): void {
    const cols = new Set(this.db.query<{ name: string }, []>('PRAGMA table_info(outbound)').all().map(c => c.name))
    if (!cols.has('of_parts')) this.db.exec('ALTER TABLE outbound ADD COLUMN of_parts INTEGER')
    const segCols = new Set(this.db.query<{ name: string }, []>('PRAGMA table_info(segments)').all().map(c => c.name))
    if (!segCols.has('memory_seen')) this.db.exec('ALTER TABLE segments ADD COLUMN memory_seen INTEGER NOT NULL DEFAULT 0')
    if (!segCols.has('prompt_key')) this.db.exec('ALTER TABLE segments ADD COLUMN prompt_key TEXT')
    const comCols = new Set(this.db.query<{ name: string }, []>('PRAGMA table_info(commitments)').all().map(c => c.name))
    if (!comCols.has('repeat_rule')) this.db.exec('ALTER TABLE commitments ADD COLUMN repeat_rule TEXT')
    this.setMeta('schema_version', String(SCHEMA_VERSION))
  }

  tx<T>(fn: () => T): T { return this.db.transaction(fn)() }

  // ─── meta ───
  getMeta(k: string): string | null {
    const r = this.db.query<{ v: string }, [string]>('SELECT v FROM meta WHERE k = ?').get(k)
    return r?.v ?? null
  }
  setMeta(k: string, v: string): void {
    this.db.query('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v)
  }
  deleteMeta(k: string): void {
    this.db.query('DELETE FROM meta WHERE k = ?').run(k)
  }
  /** 所有以 prefix 开头的 meta（引导状态按聊天分开存，重启后一次取回用） */
  metaByPrefix(prefix: string): Record<string, string> {
    const out: Record<string, string> = {}
    for (const r of this.db.query<{ k: string; v: string }, [string]>('SELECT k, v FROM meta WHERE k LIKE ?').all(`${prefix}%`)) out[r.k] = r.v
    return out
  }

  // ─── inbound ───
  insertInbound(m: NewInbound): { inserted: boolean; id: number } {
    const r = this.db.query(`INSERT INTO inbound (ukey, chat_id, kind, tg_message_id, sender_id, sender_name, text, meta, ts, received_at, state, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(ukey) DO NOTHING`).run(
      m.ukey, m.chatId, m.kind, m.tgMessageId ?? null, m.senderId ?? null, m.senderName ?? null, m.text,
      m.meta ? JSON.stringify(m.meta) : null, m.ts, this.now(), m.state ?? 'pending', m.note ?? null,
    )
    if (r.changes === 0) {
      const ex = this.db.query<{ id: number }, [string]>('SELECT id FROM inbound WHERE ukey = ?').get(m.ukey)
      return { inserted: false, id: ex?.id ?? 0 }
    }
    return { inserted: true, id: Number(r.lastInsertRowid) }
  }

  /** 收到一条 Telegram 更新：消息入账和推进 offset 在同一个事务里，崩溃时两者要么都生效要么都不生效。 */
  recordUpdate(updateId: number, m: NewInbound | null): { inserted: boolean; id: number } {
    return this.tx(() => {
      const res = m ? this.insertInbound(m) : { inserted: false, id: 0 }
      this.setMeta('tg_offset', String(updateId + 1))
      return res
    })
  }

  tgOffset(): number { return Number(this.getMeta('tg_offset') ?? 0) }

  /** 语音转写、图片下载完成后更新这条消息的文字和附加信息 */
  updateInbound(id: number, text: string, meta: Record<string, unknown>): void {
    this.db.query('UPDATE inbound SET text = ?, meta = ? WHERE id = ?').run(text, JSON.stringify(meta), id)
  }
  inbound(id: number): InboundRow | null {
    return this.db.query<InboundRow, [number]>('SELECT * FROM inbound WHERE id = ?').get(id)
  }
  inboundByKey(ukey: string): InboundRow | null {
    return this.db.query<InboundRow, [string]>('SELECT * FROM inbound WHERE ukey = ?').get(ukey)
  }
  pendingFor(chatId: string): InboundRow[] {
    return this.db.query<InboundRow, [string]>(`SELECT * FROM inbound WHERE chat_id = ? AND state = 'pending' ORDER BY id`).all(chatId)
  }
  /** 这个聊天里还挂着、没交给模型的电话记录（state='held'），按收到顺序 */
  heldFor(chatId: string): InboundRow[] {
    return this.db.query<InboundRow, [string]>(`SELECT * FROM inbound WHERE chat_id = ? AND state = 'held' ORDER BY id`).all(chatId)
  }
  chatsWithPending(): string[] {
    return this.db.query<{ chat_id: string }, []>(`SELECT DISTINCT chat_id FROM inbound WHERE state = 'pending'`).all().map(r => r.chat_id)
  }
  /** 每个聊天最老一条未处理消息（pending 或 in_turn）的收到时间 */
  oldestUnprocessed(): { chat_id: string; received_at: number }[] {
    return this.db.query<{ chat_id: string; received_at: number }, []>(
      `SELECT chat_id, MIN(received_at) AS received_at FROM inbound WHERE state IN ('pending', 'in_turn') GROUP BY chat_id`).all()
  }
  /** 这个聊天里、给定消息之前最近一条已处理的用户消息的时间（用来算"距上条多久"） */
  previousUserTs(chatId: string, beforeId: number): number | null {
    const r = this.db.query<{ ts: number }, [string, number]>(
      `SELECT ts FROM inbound WHERE chat_id = ? AND id < ? AND kind = 'user' ORDER BY id DESC LIMIT 1`).get(chatId, beforeId)
    return r?.ts ?? null
  }
  settleInbound(ids: number[], state: InboundState, note?: string): void {
    const q = this.db.query(`UPDATE inbound SET state = ?, note = COALESCE(?, note) WHERE id = ?`)
    this.tx(() => { for (const id of ids) q.run(state, note ?? null, id) })
  }
  /** 放回队列重来：缺省记一次尝试（崩溃后）；countAttempt:false 不记（停用不算失败） */
  requeueInbound(ids: number[], o: { countAttempt?: boolean } = {}): void {
    const q = this.db.query(`UPDATE inbound SET state = 'pending', turn_id = NULL, attempts = attempts + ? WHERE id = ?`)
    const inc = o.countAttempt === false ? 0 : 1
    this.tx(() => { for (const id of ids) q.run(inc, id) })
  }

  // ─── segments ───
  activeSegment(chatId: string): SegmentRow | null {
    return this.db.query<SegmentRow, [string]>(`SELECT * FROM segments WHERE chat_id = ? AND state = 'active' ORDER BY id DESC LIMIT 1`).get(chatId)
  }
  segment(id: number): SegmentRow | null {
    return this.db.query<SegmentRow, [number]>('SELECT * FROM segments WHERE id = ?').get(id)
  }
  createSegment(chatId: string, mcpToken: string, needsSeed: boolean): SegmentRow {
    return this.tx(() => {
      this.db.query(`UPDATE segments SET state = 'closed', closed_at = ?, close_reason = COALESCE(close_reason, 'superseded') WHERE chat_id = ? AND state = 'active'`).run(this.now(), chatId)
      const r = this.db.query(`INSERT INTO segments (chat_id, mcp_token, state, created_at, needs_seed, memory_seen) VALUES (?, ?, 'active', ?, ?, ?)`).run(chatId, mcpToken, this.now(), needsSeed ? 1 : 0, this.maxMemoryId())
      return this.segment(Number(r.lastInsertRowid))!
    })
  }
  setSegmentSession(id: number, sessionId: string, model: string, promptKey: string | null = null): void {
    this.db.query('UPDATE segments SET session_id = ?, model = ?, prompt_key = ? WHERE id = ?').run(sessionId, model, promptKey, id)
  }
  setSegmentModel(id: number, model: string): void {
    this.db.query('UPDATE segments SET model = ? WHERE id = ?').run(model, id)
  }
  segmentSeeded(id: number): void {
    this.db.query('UPDATE segments SET needs_seed = 0 WHERE id = ?').run(id)
  }
  segmentUsage(id: number, used: number | null, window: number | null): void {
    this.db.query('UPDATE segments SET used_tokens = COALESCE(?, used_tokens), window = COALESCE(?, window), last_used_at = ? WHERE id = ?').run(used, window, this.now(), id)
  }
  closeSegment(id: number, state: Exclude<SegmentState, 'active'>, reason: string): void {
    this.db.query(`UPDATE segments SET state = ?, closed_at = ?, close_reason = ? WHERE id = ? AND state = 'active'`).run(state, this.now(), reason, id)
  }
  setSegmentSummary(id: number, summary: string): void {
    this.db.query('UPDATE segments SET summary = ? WHERE id = ?').run(summary, id)
  }
  /** 这个聊天最近一份有效的摘要（摘要为空的段不算，所以空摘要不会覆盖上一份） */
  latestSummary(chatId: string): { segmentId: number; summary: string } | null {
    const r = this.db.query<{ id: number; summary: string }, [string]>(
      `SELECT id, summary FROM segments WHERE chat_id = ? AND summary IS NOT NULL AND summary != '' ORDER BY id DESC LIMIT 1`).get(chatId)
    return r ? { segmentId: r.id, summary: r.summary } : null
  }
  /** /summary 用：这个聊天最近一个已经结束、摘要不为空的段（进行中的段、没写成摘要的段都不算） */
  lastSummarySegment(chatId: string): SegmentRow | null {
    return this.db.query<SegmentRow, [string]>(
      `SELECT * FROM segments WHERE chat_id = ? AND state != 'active' AND summary IS NOT NULL AND summary != '' ORDER BY id DESC LIMIT 1`).get(chatId)
  }
  /** 这个聊天最近一个已经结束的段 */
  lastClosedSegment(chatId: string): SegmentRow | null {
    return this.db.query<SegmentRow, [string]>(`SELECT * FROM segments WHERE chat_id = ? AND state != 'active' ORDER BY id DESC LIMIT 1`).get(chatId)
  }
  /** 一个段里的完整流水：对方说的（已处理完的真实用户消息）和 bot 真正发出去的，按时间排 */
  segmentTranscript(segmentId: number): TranscriptEntry[] {
    const turns = this.db.query<{ id: number; inbound_ids: string }, [number]>('SELECT id, inbound_ids FROM turns WHERE segment_id = ? ORDER BY id').all(segmentId)
    const ids = new Set<number>()
    for (const t of turns) for (const i of JSON.parse(t.inbound_ids) as number[]) ids.add(i)
    const out: TranscriptEntry[] = []
    for (const id of ids) {
      const r = this.inbound(id)
      // 只算处理完的：崩溃后放回队列的消息马上会作为新消息再送一次，不能也写进摘要
      if (r && r.kind === 'user' && (r.state === 'done' || r.state === 'dead')) out.push({ who: 'user', ts: r.received_at, text: r.text, senderName: r.sender_name })
    }
    for (const t of turns) {
      for (const o of this.outboundForTurn(t.id)) {
        if (o.kind === 'text' && o.text && (o.state === 'sent' || o.state === 'ambiguous')) out.push({ who: 'bot', ts: o.sent_at ?? o.created_at, text: o.text })
      }
    }
    return out.sort((a, b) => a.ts - b.ts)
  }
  segmentTurnsOfKind(segmentId: number, kind: TurnKind): number {
    return this.db.query<{ n: number }, [number, string]>('SELECT COUNT(*) AS n FROM turns WHERE segment_id = ? AND kind = ?').get(segmentId, kind)?.n ?? 0
  }

  // ─── 长期记忆的事件（MEMORY.md 本身是文件，这里只记"哪个聊天什么时候记了什么"，用来提醒其它会话） ───
  addMemory(chatId: string | null, text: string): number {
    return Number(this.db.query('INSERT INTO memories (at, chat_id, text) VALUES (?, ?, ?)').run(this.now(), chatId, text).lastInsertRowid)
  }
  maxMemoryId(): number {
    return this.db.query<{ m: number | null }, []>('SELECT MAX(id) AS m FROM memories').get()?.m ?? 0
  }
  /** 别的聊天在 afterId 之后新记下的 */
  memoriesFromOtherChats(chatId: string, afterId: number): { id: number; text: string }[] {
    return this.db.query<{ id: number; text: string }, [number, string]>(
      `SELECT id, text FROM memories WHERE id > ? AND (chat_id IS NULL OR chat_id != ?) ORDER BY id`).all(afterId, chatId)
  }
  setMemorySeen(segmentId: number, id: number): void {
    this.db.query('UPDATE segments SET memory_seen = ? WHERE id = ? AND memory_seen < ?').run(id, segmentId, id)
  }

  segmentsByToken(token: string): SegmentRow | null {
    return this.db.query<SegmentRow, [string]>('SELECT * FROM segments WHERE mcp_token = ?').get(token)
  }
  /** 这个聊天以前有没有聊过（决定新段要不要补前情） */
  hasHistory(chatId: string): boolean {
    const r = this.db.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM inbound WHERE chat_id = ? AND state = 'done' AND kind = 'user'`).get(chatId)
    return (r?.n ?? 0) > 0
  }

  // ─── turns ───
  /** 开一轮：记下"哪几条消息、送进哪个段的哪一轮"，消息转为 in_turn。之后才允许发给 dsh。 */
  startTurn(o: { chatId: string; segmentId: number; kind: TurnKind; inboundIds: number[]; attempt: number; rootId?: number }): TurnRow {
    return this.tx(() => {
      const r = this.db.query(`INSERT INTO turns (root_id, chat_id, segment_id, kind, attempt, state, inbound_ids, started_at) VALUES (0, ?, ?, ?, ?, 'preparing', ?, ?)`)
        .run(o.chatId, o.segmentId, o.kind, o.attempt, JSON.stringify(o.inboundIds), this.now())
      const id = Number(r.lastInsertRowid)
      this.db.query('UPDATE turns SET root_id = ? WHERE id = ?').run(o.rootId ?? id, id)
      const q = this.db.query(`UPDATE inbound SET state = 'in_turn', turn_id = ? WHERE id = ?`)
      for (const iid of o.inboundIds) q.run(id, iid)
      return this.turn(id)!
    })
  }
  turn(id: number): TurnRow | null {
    return this.db.query<TurnRow, [number]>('SELECT * FROM turns WHERE id = ?').get(id)
  }
  /** 马上要发给 dsh：从这一刻起，这条消息可能已经进了 dsh 的历史 */
  markTurnSent(id: number): void {
    this.db.query(`UPDATE turns SET state = 'sent', sent_at = ? WHERE id = ?`).run(this.now(), id)
  }
  finishTurn(id: number, state: TurnState, o: { stopReason?: string; error?: string; usedTokens?: number | null } = {}): void {
    this.db.query(`UPDATE turns SET state = ?, ended_at = ?, stop_reason = ?, error = ?, used_tokens = COALESCE(?, used_tokens) WHERE id = ?`)
      .run(state, this.now(), o.stopReason ?? null, o.error ?? null, o.usedTokens ?? null, id)
  }
  markSilent(id: number, reason: string): void {
    this.db.query('UPDATE turns SET silent = 1, silent_reason = ? WHERE id = ?').run(reason.slice(0, 500), id)
  }
  /** 这一串（原始轮 + 补救轮）里已经送达或可能送达的段数。大于 0 就绝不重试。表情包（animation/sticker）本身就是一次回复，也算。 */
  deliveredInChain(rootId: number): number {
    const r = this.db.query<{ n: number }, [number]>(
      `SELECT COUNT(*) AS n FROM outbound o JOIN turns t ON o.turn_id = t.id WHERE t.root_id = ? AND o.kind IN ('text','photo','document','animation','sticker') AND o.state IN ('sent','ambiguous','pending')`).get(rootId)
    return r?.n ?? 0
  }
  /** 这一串里已经发出（或可能发出）的文字段，用来拦住模型把同样的话再发一遍。
   *  缺省只看"发到本轮所在聊天"的段（改动前就是这样）；给 chatId 时只看发到那个聊天的段（跨聊天去重按目标隔离） */
  sentTextsInChain(rootId: number, chatId?: string): string[] {
    return this.db.query<{ text: string }, [number, string | null]>(
      `SELECT o.text FROM outbound o JOIN turns t ON o.turn_id = t.id WHERE t.root_id = ? AND o.chat_id = COALESCE(?, t.chat_id) AND o.kind = 'text' AND o.state IN ('sent','ambiguous','pending') AND o.text IS NOT NULL`).all(rootId, chatId ?? null).map(r => r.text)
  }
  /** 这一轮（含重试、提醒）已经发出、可能发出或正在发的文件。缺省只看本轮所在聊天，给了 chatId 只看那个聊天 */
  sentFilesInChain(rootId: number, chatId?: string): string[] {
    return this.db.query<{ file: string }, [number, string | null]>(
      `SELECT o.file FROM outbound o JOIN turns t ON o.turn_id = t.id WHERE t.root_id = ? AND o.chat_id = COALESCE(?, t.chat_id) AND o.kind IN ('photo','document','animation','sticker') AND o.state IN ('sent','ambiguous','pending') AND o.file IS NOT NULL`).all(rootId, chatId ?? null).map(r => r.file)
  }
  /**
   * 这一串的结局：delivered 与 deliveredInChain 同口径（sent/ambiguous/pending），unsent = 没发出的内容段数。
   * 用来区分"线路断了一段都没发出去"和"模型就是没回"。
   */
  chainOutcome(rootId: number): { delivered: number; unsent: number } {
    const r = this.db.query<{ n: number }, [number]>(
      `SELECT COUNT(*) AS n FROM outbound o JOIN turns t ON o.turn_id = t.id WHERE t.root_id = ? AND o.kind IN ${CONTENT_KINDS} AND o.state = 'unsent'`).get(rootId)
    return { delivered: this.deliveredInChain(rootId), unsent: r?.n ?? 0 }
  }
  /**
   * 按消息 id 查它所在那串的结局（约定结算用）：delivered 与 deliveredForInbound 同口径，unsent 同 chainOutcome。
   * 消息还没进过任何一轮 → 都是 0。
   */
  chainOutcomeForInbound(inboundId: number): { delivered: number; unsent: number } {
    const root = this.db.query<{ root_id: number }, [number]>('SELECT t.root_id FROM inbound i JOIN turns t ON t.id = i.turn_id WHERE i.id = ?').get(inboundId)
    if (!root) return { delivered: 0, unsent: 0 }
    return { delivered: this.deliveredForInbound(inboundId), unsent: this.chainOutcome(root.root_id).unsent }
  }
  clearSilent(rootId: number): void {
    this.db.query('UPDATE turns SET silent = 0 WHERE root_id = ?').run(rootId)
  }
  segmentTurnCount(segmentId: number): number {
    return this.db.query<{ n: number }, [number]>('SELECT COUNT(*) AS n FROM turns WHERE segment_id = ?').get(segmentId)?.n ?? 0
  }
  /**
   * 这个聊天最近一轮是不是"回复发到一半网关就断了"：最近一轮状态是 crashed，
   * 且它最后一次 reply 计划发的段数多于实际发出（或可能发出）的段数。
   */
  interruptedReply(chatId: string): { sent: number; total: number } | null {
    const t = this.db.query<{ id: number; state: string }, [string]>('SELECT id, state FROM turns WHERE chat_id = ? ORDER BY id DESC LIMIT 1').get(chatId)
    if (!t || t.state !== 'crashed') return null
    const rows = this.db.query<{ okey: string | null; of_parts: number | null; state: string }, [number]>(
      `SELECT okey, of_parts, state FROM outbound WHERE turn_id = ? AND okey IS NOT NULL ORDER BY id`).all(t.id)
    if (rows.length === 0) return null
    const call = rows[rows.length - 1]!.okey!.replace(/:p\d+$/, ':')
    const mine = rows.filter(r => r.okey!.startsWith(call))
    const total = Math.max(...mine.map(r => r.of_parts ?? 0))
    const sent = mine.filter(r => r.state === 'sent' || r.state === 'ambiguous').length
    return total > sent && sent > 0 ? { sent, total } : null
  }

  silentInChain(rootId: number): boolean {
    const r = this.db.query<{ n: number }, [number]>('SELECT COUNT(*) AS n FROM turns WHERE root_id = ? AND silent = 1').get(rootId)
    return (r?.n ?? 0) > 0
  }

  // ─── outbound ───
  /** 先记"打算发"，再真的发；崩溃时留下的 pending 一律按"可能已送达"处理，绝不重发。 */
  outboundIntent(o: { okey?: string | null; chatId: string; turnId: number | null; part: number; ofParts?: number | null; kind: OutboundKind; text?: string | null; file?: string | null; replyTo?: number | null }): number {
    const r = this.db.query(`INSERT INTO outbound (okey, chat_id, turn_id, part, of_parts, kind, text, file, reply_to, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
      .run(o.okey ?? null, o.chatId, o.turnId, o.part, o.ofParts ?? null, o.kind, o.text ?? null, o.file ?? null, o.replyTo ?? null, this.now())
    return Number(r.lastInsertRowid)
  }
  outboundResult(id: number, state: Exclude<OutboundState, 'pending'>, o: { tgMessageId?: number | null; error?: string | null } = {}): void {
    this.db.query('UPDATE outbound SET state = ?, tg_message_id = ?, error = ?, sent_at = ? WHERE id = ?')
      .run(state, o.tgMessageId ?? null, o.error ?? null, state === 'sent' ? this.now() : null, id)
  }
  /**
   * 某个聊天里没发出的内容段（补发候选）：属于某个回合、id 大于 afterId（补发水位）、created_at >= sinceMs，按 id 升序。
   * 要拿到超时的（记 too_old 用）就传 sinceMs = 0。
   */
  unsentRows(chatId: string, afterId: number, sinceMs: number): UnsentRow[] {
    const rows = this.db.query<OutboundRow & { root_id: number; inbound_ids: string }, [string, number, number]>(
      `SELECT o.*, t.root_id AS root_id, r.inbound_ids AS inbound_ids FROM outbound o JOIN turns t ON o.turn_id = t.id JOIN turns r ON r.id = t.root_id
       WHERE o.chat_id = ? AND o.state = 'unsent' AND o.kind IN ${CONTENT_KINDS} AND o.id > ? AND o.created_at >= ? ORDER BY o.id`).all(chatId, afterId, sinceMs)
    const chains = new Map<number, { sources: string[]; round: number }>()
    const metaQ = this.db.query<{ meta: string | null }, [number]>('SELECT meta FROM inbound WHERE id = ?')
    return rows.map(({ inbound_ids, ...o }) => {
      let c = chains.get(o.root_id)
      if (!c) {
        c = { sources: [], round: 0 }
        let ids: unknown = []
        try { ids = JSON.parse(inbound_ids) } catch {}
        for (const id of Array.isArray(ids) ? ids : []) {
          if (typeof id !== 'number') continue
          let m: { source?: unknown; round?: unknown } | null = null
          try { m = JSON.parse(metaQ.get(id)?.meta ?? 'null') } catch {}
          if (typeof m?.source === 'string' && !c.sources.includes(m.source)) c.sources.push(m.source)
          if (typeof m?.round === 'number' && Number.isFinite(m.round) && m.round > c.round) c.round = m.round
        }
        chains.set(o.root_id, c)
      }
      return { ...o, sources: [...c.sources], round: c.round }
    })
  }
  /** 有没发出内容段（属于某个回合、created_at >= afterMs）的聊天 */
  chatsWithUnsent(afterMs: number): string[] {
    return this.db.query<{ chat_id: string }, [number]>(
      `SELECT DISTINCT chat_id FROM outbound WHERE state = 'unsent' AND turn_id IS NOT NULL AND kind IN ${CONTENT_KINDS} AND created_at >= ? ORDER BY chat_id`).all(afterMs).map(r => r.chat_id)
  }
  outboundForTurn(turnId: number): OutboundRow[] {
    return this.db.query<OutboundRow, [number]>('SELECT * FROM outbound WHERE turn_id = ? ORDER BY id').all(turnId)
  }

  // ─── 收尾没结束的轮（启动补救与停止收尾共用） ───
  /**
   * 上次没正常退出时调用。规则见 settleOpenTurns。
   */
  recoverOnStartup(maxAttempts: number): RecoveryReport {
    return this.settleOpenTurns(maxAttempts, 'restart')
  }

  /**
   * 网关停止、等进行中的轮到点仍没结束时调用（关账本之前）。规则与启动补救同一套，差别：错误文案写 stopped；
   * 手动停用不算失败（用户 11-30 定），sent 轮没送达的入站放回队列但不计尝试次数，因此也不会因此变 dead。
   * 调用方须保证此后不再有对这些轮的结束写入（engine.stop 到点后会让还在跑的回合不再写账本）。
   */
  settleOnStop(): RecoveryReport {
    return this.settleOpenTurns(Number.POSITIVE_INFINITY, 'stop')
  }

  /**
   * 收尾还在 preparing / sent 的轮。规则：
   * - 还在 preparing 的轮：没发给 dsh，消息放回队列，段照常续用。
   * - 已经 sent 的轮：不知道消息进没进 dsh 的历史，段作废（下一轮开新段、用账本补前情）。
   *   这一串已经有回复送达（或可能送达）就不再重试，否则放回队列：启动补救计一次尝试（超过 maxAttempts 记 dead），
   *   停止收尾不计（停用不是失败）。
   * - 还在 pending 的发送记录：可能已经发出去了，记为 ambiguous，绝不重发。
   */
  private settleOpenTurns(maxAttempts: number, cause: 'restart' | 'stop'): RecoveryReport {
    const why = cause === 'restart'
      ? { outbound: 'gateway restarted before the result was recorded', preparing: 'gateway restarted before sending', sent: 'gateway restarted during the turn' }
      : { outbound: 'gateway stopped before the result was recorded', preparing: 'gateway stopped before sending', sent: 'gateway stopped during the turn' }
    return this.tx(() => {
      const rep: RecoveryReport = { crashedTurns: [], abortedTurns: [], requeued: [], settled: [], abandonedSegments: [], ambiguousOutbound: [] }
      for (const o of this.db.query<{ id: number }, []>(`SELECT id FROM outbound WHERE state = 'pending'`).all()) {
        this.outboundResult(o.id, 'ambiguous', { error: why.outbound })
        rep.ambiguousOutbound.push(o.id)
      }
      const open = this.db.query<TurnRow, []>(`SELECT * FROM turns WHERE state IN ('preparing', 'sent') ORDER BY id`).all()
      for (const t of open) {
        const ids = JSON.parse(t.inbound_ids) as number[]
        const stillMine = ids.filter(id => this.inbound(id)?.turn_id === t.id && this.inbound(id)?.state === 'in_turn')
        if (t.state === 'preparing') {
          this.finishTurn(t.id, 'aborted', { error: why.preparing })
          rep.abortedTurns.push(t.id)
          const q = this.db.query(`UPDATE inbound SET state = 'pending', turn_id = NULL WHERE id = ?`)
          for (const id of stillMine) { q.run(id); rep.requeued.push(id) }
          continue
        }
        this.finishTurn(t.id, 'crashed', { error: why.sent })
        rep.crashedTurns.push(t.id)
        const seg = this.segment(t.segment_id)
        if (seg && seg.state === 'active') {
          this.closeSegment(seg.id, 'abandoned', 'crash')
          rep.abandonedSegments.push(seg.id)
        }
        if (this.deliveredInChain(t.root_id) > 0 || this.silentInChain(t.root_id)) {
          this.settleInbound(stillMine, 'done', 'replied before crash')
          rep.settled.push(...stillMine)
        } else {
          for (const id of stillMine) {
            const row = this.inbound(id)!
            if (cause === 'stop') {
              this.db.query(`UPDATE inbound SET state = 'pending', turn_id = NULL WHERE id = ?`).run(id)
              rep.requeued.push(id)
            } else if (row.attempts + 1 > maxAttempts) {
              this.settleInbound([id], 'dead', 'too many crashes')
            } else {
              this.requeueInbound([id])
              rep.requeued.push(id)
            }
          }
        }
      }
      // 防御：in_turn 但对应的轮已经结束（启动时理论上不会出现；停止时是到点被搁下、正等重试的那批）
      for (const r of this.db.query<{ id: number }, []>(`SELECT i.id FROM inbound i LEFT JOIN turns t ON i.turn_id = t.id WHERE i.state = 'in_turn' AND (t.id IS NULL OR t.state NOT IN ('preparing','sent'))`).all()) {
        this.db.query(`UPDATE inbound SET state = 'pending', turn_id = NULL WHERE id = ?`).run(r.id)
        rep.requeued.push(r.id)
      }
      return rep
    })
  }

  // ─── 前情：从账本取最近原话（对方说的 + bot 真正发出去的） ───
  recentTranscript(chatId: string, o: { maxChars: number; sinceMs?: number; excludeInboundIds?: number[] }): TranscriptEntry[] {
    const since = o.sinceMs ?? 0
    const exclude = new Set(o.excludeInboundIds ?? [])
    // 排序一律用本机时钟（收到 / 发出的毫秒时间）：Telegram 给的消息时间只到秒，同一秒里的一问一答会排乱
    const users = this.db.query<{ id: number; ts: number; text: string; sender_name: string | null }, [string, number]>(
      `SELECT id, received_at AS ts, text, sender_name FROM inbound WHERE chat_id = ? AND kind = 'user' AND state IN ('done', 'dead') AND received_at > ? ORDER BY id DESC LIMIT 400`).all(chatId, since)
    const bots = this.db.query<{ ts: number; text: string }, [string, number]>(
      `SELECT COALESCE(sent_at, created_at) AS ts, text FROM outbound WHERE chat_id = ? AND kind = 'text' AND state IN ('sent', 'ambiguous') AND turn_id IS NOT NULL AND created_at > ? ORDER BY id DESC LIMIT 400`).all(chatId, since)
    const all: TranscriptEntry[] = [
      ...users.filter(u => !exclude.has(u.id)).map(u => ({ who: 'user' as const, ts: u.ts, text: u.text, senderName: u.sender_name })),
      ...bots.map(b => ({ who: 'bot' as const, ts: b.ts, text: b.text })),
    ].sort((a, b) => b.ts - a.ts)
    const out: TranscriptEntry[] = []
    let used = 0
    for (const e of all) {
      if (used + e.text.length > o.maxChars && out.length > 0) break
      out.push(e)
      used += e.text.length
    }
    return out.reverse()
  }

  // ─── 事件 ───
  event(chatId: string | null, kind: string, data?: Record<string, unknown>): void {
    this.db.query('INSERT INTO events (at, chat_id, kind, data) VALUES (?, ?, ?, ?)').run(this.now(), chatId, kind, data ? JSON.stringify(data) : null)
  }
  lastEvent(chatId: string, kind: string): { at: number; data: string | null } | null {
    return this.db.query<{ at: number; data: string | null }, [string, string]>('SELECT at, data FROM events WHERE chat_id = ? AND kind = ? ORDER BY id DESC LIMIT 1').get(chatId, kind)
  }
}
