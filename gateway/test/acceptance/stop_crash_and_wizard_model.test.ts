// 验收：stop-crash-and-wizard-model（任务文件 .devflow/stop-crash-and-wizard-model.md 条目 1、2）。
// 黑盒：配置文件起网关子进程、发 SIGTERM、杀假 dsh 进程、看账本（只读）、假 Telegram 收到的消息、假 dsh 的启动记录。
// 条目 1：停止等待期内假 dsh 先退出 → 进行中的轮不按崩溃计次数；平时崩溃照旧计一次。
// 条目 2：向导选到旧 dsh 还没有的新模型 → 开轮前先重启 dsh；当前模型旧 dsh 里就有则不额外重启。
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { DS_KEY, FRIEND, OWNER, chatPrompts, configCalls, dshStarts, evs, inboundRow, labels, lifecycle, openProviderMenu, patchRoutes, q, seedCreds, seedProviders, until, waitSentText, waitText, withBot, type BotEnv, type Ctx } from './_acc'

setDefaultTimeout(120_000)

const turns = (c: Ctx) => q<Record<string, any>>(c.b, 'SELECT * FROM turns ORDER BY id')
const FAIL_NOTICE = /仍然失败|已放弃|重试/

/** 发 SIGTERM；killDsh 为真时紧接着把假 dsh 杀掉（模拟 Ctrl+C / launchd 停止时 dsh 与网关同时收到信号、dsh 先退出） */
async function stopTimed(c: Ctx, killDsh: boolean): Promise<{ ms: number; code: number | null }> {
  const gw = c.gw
  const p = gw.proc!
  const pids = lifecycle(c.b).filter(l => l.event === 'start').map(l => l.pid)
  const t0 = Date.now()
  p.kill('SIGTERM')
  if (killDsh) for (const pid of pids) { try { process.kill(pid, 'SIGKILL') } catch {} }
  const guard = setTimeout(() => p.kill('SIGKILL'), 30_000)
  await p.exited
  clearTimeout(guard)
  gw.proc = null
  return { ms: Date.now() - t0, code: p.exitCode }
}

/** 对方发一条消息，等模型收到 prompt 且账本里这一轮已建好 */
async function sendAndWaitInFlight(c: Ctx, text: string): Promise<number> {
  const mid = c.tg.pushText(FRIEND, text)
  await until(() => chatPrompts(c.b).length >= 1 && turns(c).length >= 1, '模型收到 prompt 且账本里有这一轮', 20_000)
  return mid
}

describe('条目 1：停止等待期内假 dsh 先退出，不按崩溃计次数', () => {
  test('C1 轮进行中停网关、假 dsh 随即退出：入站 pending、attempts 不变、不是 dead、主人没收到失败通知；同状态目录重启后对方收到回复、入站 done', async () => {
    await withBot({ gw: { stop_wait_ms: 8_000 } }, async c => {
      const mid = await sendAndWaitInFlight(c, '你好 !slow:3000')
      const attemptsBefore = inboundRow(c.b, FRIEND, mid)!.attempts
      await stopTimed(c, true)
      expect(c.tg.sentTo(FRIEND).map(s => s.text), '前提：回复没送达，对方此时没收到任何消息').toEqual([])
      const row = inboundRow(c.b, FRIEND, mid)!
      expect(row.state, `不该是 dead/done，实得 ${JSON.stringify(row)}`).toBe('pending')
      expect(row.attempts, `停前 attempts=${attemptsBefore}，停后 attempts=${row.attempts}`).toBe(attemptsBefore)
      expect(c.tg.sentTo(OWNER).map(s => s.text ?? '').filter(t => FAIL_NOTICE.test(t)), '主人不该收到「重试后仍然失败」类通知').toEqual([])
      const open = turns(c).filter(r => r.state === 'preparing' || r.state === 'sent')
      expect(open, `残留未收尾的轮 ${JSON.stringify(open)}`).toEqual([])
      await c.gw.start()
      await waitSentText(c.tg, FRIEND, '收到：', 0, 40_000)
      await until(() => inboundRow(c.b, FRIEND, mid)?.state === 'done', '重启后入站落定为 done', 10_000)
      expect(c.tg.sentTo(FRIEND).length, '重启后对方至少收到一条回复').toBeGreaterThanOrEqual(1)
    })
  })

  test('C1b 入站已崩溃 3 次（默认 max_turn_retries=2，再多计一次就会判 dead）后，第 4 次尝试进行中停网关、假 dsh 随即退出：仍是 pending、attempts 不变、不是 dead、主人没收到失败通知；重启后 done', async () => {
    await withBot({ gw: { stop_wait_ms: 8_000 } }, async c => {
      const mid = c.tg.pushText(FRIEND, '你好 !crash:3:c1b !slow:4000')
      await until(() => chatPrompts(c.b).length >= 4 && inboundRow(c.b, FRIEND, mid)?.attempts === 3 && turns(c).at(-1)?.state === 'sent', '前三次崩溃后第 4 次尝试进行中', 30_000)
      const attemptsBefore = inboundRow(c.b, FRIEND, mid)!.attempts
      await stopTimed(c, true)
      const row = inboundRow(c.b, FRIEND, mid)!
      expect(row.state, `不该是 dead/done，实得 ${JSON.stringify(row)}`).toBe('pending')
      expect(row.attempts, `停前 attempts=${attemptsBefore}，停后 attempts=${row.attempts}`).toBe(attemptsBefore)
      expect(c.tg.sentTo(OWNER).map(s => s.text ?? '').filter(t => FAIL_NOTICE.test(t)), '主人不该收到「重试后仍然失败」类通知').toEqual([])
      await c.gw.start()
      await waitSentText(c.tg, FRIEND, '收到：', 0, 40_000)
      await until(() => inboundRow(c.b, FRIEND, mid)?.state === 'done', '重启后入站落定为 done', 10_000)
    })
  })
})

describe('条目 1 回归：平时（未停止）崩溃照旧', () => {
  test('C2 平时假 dsh 中途崩溃（!crash:1）：这条入站 attempts 加 1，随后重试成功 done', async () => {
    await withBot({}, async c => {
      const mid = c.tg.pushText(FRIEND, '你好 !crash:1:c2')
      await until(() => lifecycle(c.b).some(l => l.event === 'crash'), '假 dsh 崩溃一次', 20_000)
      await waitSentText(c.tg, FRIEND, '收到：', 0, 40_000)
      await until(() => inboundRow(c.b, FRIEND, mid)?.state === 'done', '入站落定为 done', 10_000)
      const row = inboundRow(c.b, FRIEND, mid)!
      expect(row.attempts, `崩溃一次应计一次尝试，实得 ${JSON.stringify(row)}`).toBe(1)
      expect(turns(c).some(t => t.state === 'crashed'), '崩溃的那一轮应记为 crashed').toBe(true)
    })
  })
})

// ───────── 条目 2 ─────────

const KEY = 'test-key-7crashwiz0000000001'
const OLD = ['a1', 'a2']
const writeFile = (b: BotEnv, bigModels: string[]) =>
  seedProviders(b.root, [{ name: 'bigprov', baseURL: 'https://big.example.com/v1', models: bigModels }])
const seedAll = (b: BotEnv) => {
  writeFile(b, OLD)
  seedCreds(b.root, { ...DS_KEY, PROVIDER_BIGPROV_KEY: KEY })
}

/** /provider → 切到这家 → bigprov → 点模型；返回结果文字 */
async function pickViaMenu(c: Ctx, model: string): Promise<string> {
  const { tg } = c
  const m = await openProviderMenu(tg)
  tg.clickButton(OWNER, OWNER, m.messageId, '切到这家')
  await waitText(tg, OWNER, m.messageId, t => t === '【系统】切到哪家？（✅ 是现在用的）', '切到哪家')
  const bigBtn = labels(tg, m.messageId).find(l => l === 'bigprov' || l.endsWith(' bigprov') || l.startsWith('bigprov ')) ?? 'bigprov'
  tg.clickButton(OWNER, OWNER, m.messageId, bigBtn)
  await waitText(tg, OWNER, m.messageId, t => t === '【系统】「bigprov」的模型（✅ 是现在用的）：', 'bigprov 模型列表')
  tg.clickButton(OWNER, OWNER, m.messageId, model)
  return waitText(tg, OWNER, m.messageId, t => t.startsWith('【系统】已换成'), `切换到 ${model} 的结果`)
}

/** 预热（dsh 以旧路由 a1、a2 启动，当前仍是内置模型）→ 占住 dsh → 改文件并等网关记下 restart_needed */
async function oldDshBusyThenChange(c: Ctx, newModels: string[]): Promise<void> {
  // 用对方的聊天预热：主人这边还没有会话，选模型时只记下覆盖，下一条消息开新会话时才真正用到
  c.tg.pushText(FRIEND, '预热一下')
  await waitSentText(c.tg, FRIEND, '收到：预热一下', 0, 30_000)
  expect(patchRoutes(c.b).bigprov?.models?.map((m: any) => m.id), '前提：dsh 启动时拿到的是旧模型').toEqual(OLD)
  c.tg.pushText(FRIEND, '!slow:8000 !say:慢慢聊')
  await until(() => chatPrompts(c.b).some(p => p.text.includes('!slow:8000')), 'dsh 收到慢的那一轮', 20_000)
  const reloaded = evs(c.b, 'providers.reloaded').length
  const needed = evs(c.b, 'config.restart_needed').length
  writeFile(c.b, newModels)
  await until(() => evs(c.b, 'providers.reloaded').length > reloaded, '网关读到新的 providers.json', 10_000)
  await until(() => evs(c.b, 'config.restart_needed').length > needed, '网关记下 config.restart_needed', 10_000)
}

describe('条目 2：向导选到旧 dsh 没有的新模型', () => {
  test('W1 旧 dsh 只有 a1、a2，文件改成 a1、a2、zz-new 后经菜单选 zz-new：下一轮开始前 dsh 重启一次，这一轮用 zz-new 成功、对方收到回复', async () => {
    await withBot({ before: seedAll }, async c => {
      await oldDshBusyThenChange(c, [...OLD, 'zz-new'])
      const starts = dshStarts(c.b)
      await pickViaMenu(c, 'zz-new')
      const mid = c.tg.pushText(OWNER, '选了新模型之后的话')
      await waitSentText(c.tg, OWNER, '收到：选了新模型之后的话', 0, 60_000)
      await until(() => inboundRow(c.b, OWNER, mid)?.state === 'done', '入站落定为 done', 10_000)
      expect(dshStarts(c.b), `这一轮开始前 dsh 应被重启一次，lifecycle=${JSON.stringify(lifecycle(c.b))}`).toBe(starts + 1)
      expect(patchRoutes(c.b).bigprov?.models?.map((m: any) => m.id), '重启后的 dsh 拿到新路由').toContain('zz-new')
      const zz = configCalls(c.b).filter(x => x.configId === 'model' && x.value.includes('zz-new'))
      expect(zz.length, '应有把模型设成 zz-new 的调用').toBeGreaterThanOrEqual(1)
      expect(zz.filter(x => x.ok === false), 'dsh 不该拒绝 zz-new（unknown model）').toEqual([])
      expect(turns(c).filter(t => t.state === 'crashed' || t.state === 'failed'), '不该有失败的轮').toEqual([])
      expect(c.tg.sentTo(OWNER).map(s => s.text ?? '').filter(t => t.includes('换模型没成功')), '主人不该收到「换模型没成功」').toEqual([])
      expect(c.tg.sentTo(OWNER).map(s => s.text ?? '').filter(t => FAIL_NOTICE.test(t)), '主人不该收到失败通知').toEqual([])
    })
  })

  test('W2 回归：文件改了但当前模型 a2 旧 dsh 里就有：下一轮不额外重启 dsh，对方收到回复', async () => {
    await withBot({ before: seedAll }, async c => {
      await oldDshBusyThenChange(c, [...OLD, 'zz-new'])
      await pickViaMenu(c, 'a2')
      const starts = dshStarts(c.b)
      const mid = c.tg.pushText(OWNER, '选了老模型之后的话')
      await waitSentText(c.tg, OWNER, '收到：选了老模型之后的话', 0, 60_000)
      await until(() => inboundRow(c.b, OWNER, mid)?.state === 'done', '入站落定为 done', 10_000)
      expect(dshStarts(c.b), `当前模型旧 dsh 里就有，不该多重启，lifecycle=${JSON.stringify(lifecycle(c.b))}`).toBe(starts)
    })
  })
})
