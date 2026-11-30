// 验收：停网关时给还在进行的轮收尾（接口文件 .devflow/stop-settle-turns-接口.md 第 1、2 节，共 7 条）。
// 黑盒：只用配置文件起网关子进程、发 SIGTERM、看退出码/耗时、日志事件、假 Telegram 收到的消息、账本（bun:sqlite 只读）。
// 假模型的「慢」指令：!slow:MS（回复前等 MS 毫秒）；没有 !say 时回复「收到：<对方最后一句>」。
// 对方一律用 FRIEND 发消息。
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { rmSync } from 'fs'
import { FakeTelegram } from '../fakes/fake-telegram'
import { FRIEND, Gateway, evs, inboundRow, makeBot, prompts, q, sleep, until, waitSentText, warmUp, withBot, type Ctx } from './_acc'

setDefaultTimeout(60_000)

const turns = (c: Ctx) => q<Record<string, any>>(c.b, 'SELECT * FROM turns ORDER BY id')
const lastTurn = (c: Ctx) => turns(c).at(-1)

/** 发 SIGTERM，量退出耗时和退出码（不用夹具的 stop：它不返回这两个值，且 15 秒后会改用强杀掩盖"退不出去"） */
async function stopTimed(gw: Gateway): Promise<{ ms: number; code: number | null }> {
  const p = gw.proc!
  const t0 = Date.now()
  p.kill('SIGTERM')
  const guard = setTimeout(() => p.kill('SIGKILL'), 20_000)
  await p.exited
  clearTimeout(guard)
  gw.proc = null
  return { ms: Date.now() - t0, code: p.exitCode }
}

/** 对方发一条慢消息，等模型收到这条 prompt、账本里这一轮已建好 */
async function sendSlowAndWaitInFlight(c: Ctx, slowMs: number): Promise<number> {
  const mid = c.tg.pushText(FRIEND, `你好 !slow:${slowMs}`)
  await until(() => prompts(c.b).length >= 1 && turns(c).length >= 1, '模型收到 prompt 且账本里有这一轮', 20_000)
  return mid
}

/** 场景：stop_wait_ms=300、模型慢 5000ms，轮进行中停网关 */
async function slowStopScenario(fn: (c: Ctx, mid: number, stop: { ms: number; code: number | null }) => Promise<void>): Promise<void> {
  await withBot({ gw: { stop_wait_ms: 300 } }, async c => {
    const mid = await sendSlowAndWaitInFlight(c, 5_000)
    const stop = await stopTimed(c.gw)
    await fn(c, mid, stop)
  })
}

describe('停网关时收尾还在进行的轮', () => {
  test('#1 轮比 stop_wait_ms 慢：10 秒内正常退出（退出码 0），最后一轮 crashed 且 error 含 stopped，没有 preparing/sent', async () => {
    await slowStopScenario(async (c, _mid, stop) => {
      expect(stop.ms, `退出耗时 ${stop.ms}ms`).toBeLessThan(10_000)
      expect(stop.code).toBe(0)
      const t = lastTurn(c)
      expect(t, `turns 实得 ${JSON.stringify(turns(c))}`).toBeTruthy()
      expect(t!.state).toBe('crashed')
      expect(String(t!.error)).toContain('stopped')
      const open = turns(c).filter(r => r.state === 'preparing' || r.state === 'sent')
      expect(open, `残留未收尾的轮 ${JSON.stringify(open)}`).toEqual([])
    })
  })

  test('#2 同 #1：被收尾的轮对应的入站消息重新排队（pending），turn_id 为空', async () => {
    await slowStopScenario(async (c, mid) => {
      const row = inboundRow(c.b, FRIEND, mid)
      expect(row, '账本里应有这条入站消息').toBeTruthy()
      expect(row!.state).toBe('pending')
      expect(row!.turn_id ?? null).toBeNull()
      // 反向：没有回复送达，所以不能被记成 done
      expect(c.tg.sentTo(FRIEND).map(s => s.text)).toEqual([])
    })
  })

  test('#3 同 #1 之后重新启动网关：这条消息照常得到回复「收到：你好」，且只回一次', async () => {
    await slowStopScenario(async c => {
      await c.gw.start()
      await waitSentText(c.tg, FRIEND, '收到：你好', 0, 40_000)
      await until(() => q(c.b, "SELECT 1 FROM inbound WHERE state = 'done'").length === 1, '入站落定为 done', 10_000)
      expect(q(c.b, "SELECT state FROM inbound WHERE state = 'pending'")).toEqual([])
      await sleep(1_000)
      expect(c.tg.sentTo(FRIEND).filter(s => (s.text ?? '').includes('收到：你好'))).toHaveLength(1)
    })
  })

  test('#4a 轮已正常结束后停网关：该轮仍是 ok，没有被改成 crashed，入站 done', async () => {
    await withBot({ gw: { stop_wait_ms: 300 } }, async c => {
      const mid = c.tg.pushText(FRIEND, '你好')
      await waitSentText(c.tg, FRIEND, '收到：你好')
      await until(() => lastTurn(c)?.state === 'ok', '这一轮落成 ok', 10_000)
      const before = turns(c)
      const stop = await stopTimed(c.gw)
      expect(stop.code).toBe(0)
      expect(turns(c)).toEqual(before)
      expect(lastTurn(c)!.state).toBe('ok')
      expect(inboundRow(c.b, FRIEND, mid)!.state).toBe('done')
    })
  })

  test('#4b 轮在 stop_wait_ms 内结束（等 8 秒、模型慢 1.5 秒）但回复被停止拦下没送达：停网关后入站 pending、attempts 不变；同一状态目录再启动后最终 done 且对方收到回复', async () => {
    await withBot({ gw: { stop_wait_ms: 8_000 } }, async c => {
      const mid = await sendSlowAndWaitInFlight(c, 1_500)
      const attemptsBefore = inboundRow(c.b, FRIEND, mid)!.attempts
      const stop = await stopTimed(c.gw)
      expect(stop.code).toBe(0)
      expect(stop.ms, `退出耗时 ${stop.ms}ms`).toBeLessThan(10_000)
      expect(turns(c)[0]!.state).toBe('ok')
      expect(turns(c)[0]!.error ?? null).toBeNull()
      expect(turns(c).filter(t => t.state !== 'ok'), '不该有被收尾（crashed/aborted）或残留的轮').toEqual([])
      expect(c.tg.sentTo(FRIEND).map(s => s.text), '前提：回复被停止拦下，对方此时没收到任何消息').toEqual([])
      const row = inboundRow(c.b, FRIEND, mid)!
      expect(row.state, `回复没送达的入站应放回 pending，实得 ${JSON.stringify(row)}`).toBe('pending')
      expect(row.attempts, `停前 attempts=${attemptsBefore}，停后 attempts=${row.attempts}`).toBe(attemptsBefore)
      // 同一个 state 目录再启动：补回这条消息的回复
      await c.gw.start()
      await waitSentText(c.tg, FRIEND, '收到：你好', 0, 40_000)
      await until(() => inboundRow(c.b, FRIEND, mid)?.state === 'done', '重启后入站落定为 done', 10_000)
      expect(c.tg.sentTo(FRIEND).length, '重启后对方至少收到一条回复').toBeGreaterThanOrEqual(1)
    })
  })

  test('#5 没有进行中的轮时停网关：正常退出（码 0），turns 一行不多、不改', async () => {
    await withBot({ gw: { stop_wait_ms: 300 } }, async c => {
      await warmUp(c.tg)
      await until(() => lastTurn(c)?.state === 'ok', '预热那一轮落成 ok', 10_000)
      const before = turns(c)
      expect(before).toHaveLength(1)
      const stop = await stopTimed(c.gw)
      expect(stop.code).toBe(0)
      expect(turns(c)).toEqual(before)
    })
  })

  test('#7 停止时日志里先 gateway.stopping、再有 gateway.stopped（各一次）', async () => {
    await slowStopScenario(async c => {
      const stopping = evs(c.b, 'gateway.stopping')
      const stopped = evs(c.b, 'gateway.stopped')
      expect(stopping).toHaveLength(1)
      expect(stopped, '只有 stopping 没有 stopped').toHaveLength(1)
    })
  })

  test('#7b 没有进行中的轮时停网关，日志同样有 gateway.stopped', async () => {
    await withBot({ gw: { stop_wait_ms: 300 } }, async c => {
      await warmUp(c.tg)
      await stopTimed(c.gw)
      expect(evs(c.b, 'gateway.stopped')).toHaveLength(1)
    })
  })
})

describe('stop_wait_ms 配置校验', () => {
  async function expectConfigError(v: unknown) {
    const tg = new FakeTelegram()
    const b = makeBot(tg, { gw: { stop_wait_ms: v } })
    const g = new Gateway(b)
    try {
      const code = await g.startExpectExit()
      expect(code, '应当启动失败并退出').not.toBeNull()
      expect(code).not.toBe(0)
      await until(() => (g.stderr + g.stdout).includes('stop_wait_ms'), '错误信息里出现 stop_wait_ms', 3_000).catch(() => {})
      expect(g.stderr + g.stdout).toContain('stop_wait_ms')
    } finally { await g.stop().catch(() => {}); tg.stop(); rmSync(b.root, { recursive: true, force: true }) }
  }

  test('#6a stop_wait_ms=-1：报配置错误、不启动，错误信息含 stop_wait_ms', async () => { await expectConfigError(-1) })
  test('#6b stop_wait_ms="abc"：报配置错误、不启动，错误信息含 stop_wait_ms', async () => { await expectConfigError('abc') })

  test('#10a stop_wait_ms=16000（超过上限 15000）：报配置错误、不启动，错误信息含 stop_wait_ms', async () => { await expectConfigError(16_000) })

  test('#10b stop_wait_ms=15000（上限本身）：能正常启动，并能回复消息', async () => {
    await withBot({ gw: { stop_wait_ms: 15_000 } }, async c => {
      expect(c.gw.proc, '网关进程应在运行').toBeTruthy()
      expect(c.gw.proc!.exitCode).toBeNull()
      c.tg.pushText(FRIEND, '你好')
      await waitSentText(c.tg, FRIEND, '收到：你好')
    })
  })
})

describe('第二轮：手动停用不算一次失败', () => {
  test('#8 慢轮中停网关：被收尾的入站 pending，且 attempts 与停前相同（不加 1）', async () => {
    await withBot({ gw: { stop_wait_ms: 300 } }, async c => {
      const mid = await sendSlowAndWaitInFlight(c, 5_000)
      const before = inboundRow(c.b, FRIEND, mid)
      expect(before, '停前账本里应有这条入站消息').toBeTruthy()
      const attemptsBefore = before!.attempts
      await stopTimed(c.gw)
      const after = inboundRow(c.b, FRIEND, mid)
      expect(after!.state).toBe('pending')
      expect(after!.attempts, `停前 attempts=${attemptsBefore}，停后 attempts=${after!.attempts}`).toBe(attemptsBefore)
    })
  })

  test('#9 同一条消息连续 3 次「启动→轮进行中→停网关」：入站仍是 pending（不是 dead），再启动一次能得到回复', async () => {
    await withBot({ gw: { stop_wait_ms: 300 } }, async c => {
      const mid = await sendSlowAndWaitInFlight(c, 5_000)
      for (let round = 1; round <= 3; round++) {
        if (round > 1) {
          await c.gw.start()
          await until(() => prompts(c.b).length >= round && turns(c).length >= round, `第 ${round} 次启动后模型再次收到这条消息`, 30_000)
        }
        await stopTimed(c.gw)
        const row = inboundRow(c.b, FRIEND, mid)
        expect(row!.state, `第 ${round} 次停网关后入站应为 pending，实得 ${JSON.stringify(row)}`).toBe('pending')
        expect(row!.turn_id ?? null).toBeNull()
      }
      expect(c.tg.sentTo(FRIEND).map(s => s.text), '3 次都被停掉，不该有任何回复送达').toEqual([])
      await c.gw.start()
      await waitSentText(c.tg, FRIEND, '收到：你好', 0, 40_000)
      await until(() => inboundRow(c.b, FRIEND, mid)?.state === 'done', '入站落定为 done', 10_000)
    })
  })
})
