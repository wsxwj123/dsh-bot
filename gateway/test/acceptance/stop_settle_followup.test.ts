// 验收：stop-settle-followup（任务文件 .devflow/stop-settle-followup.md 第 1–4 条）。
// 黑盒：配置文件起网关子进程、发 SIGTERM、看退出耗时/退出码、账本（只读）、假 Telegram 收到的消息、假 dsh 的启动记录。
// 另有一个测试内生成的"赖着不走的假 dsh"（包一层 fake-acp：忽略 SIGTERM，关输入后按设定延迟才退出，-1 = 永不退出）。
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { FAKE_ACP, FRIEND, Gateway, OWNER, chatPrompts, dshStarts, inboundRow, lifecycle, q, sleep, until, waitSentText, warmUp, withBot, type BotEnv, type Ctx } from './_acc'

setDefaultTimeout(90_000)

const turns = (c: Ctx) => q<Record<string, any>>(c.b, 'SELECT * FROM turns ORDER BY id')

async function stopTimed(gw: Gateway): Promise<{ ms: number; code: number | null }> {
  const p = gw.proc!
  const t0 = Date.now()
  p.kill('SIGTERM')
  const guard = setTimeout(() => p.kill('SIGKILL'), 30_000)
  await p.exited
  clearTimeout(guard)
  gw.proc = null
  return { ms: Date.now() - t0, code: p.exitCode }
}

/** 临时根目录 + 赖着不走的假 dsh 命令。exitDelayMs：关输入后多久才退（-1 永不退）；忽略 SIGTERM */
function stubDsh(exitDelayMs: number): { root: string; dsh_command: string[] } {
  const root = mkdtempSync(join(tmpdir(), 'dshacc-'))
  const script = join(root, 'stubborn-dsh.ts')
  writeFileSync(script, `
const realExit = process.exit.bind(process)
process.on('SIGTERM', () => {})
process.on('SIGINT', () => {})
process.on('SIGHUP', () => {})
setInterval(() => {}, 1000)
;(process as any).exit = (code?: number) => { if (${exitDelayMs} >= 0) setTimeout(() => realExit(code ?? 0), ${exitDelayMs}) }
await import(${JSON.stringify(FAKE_ACP)})
`)
  return { root, dsh_command: ['bun', script, '--state', join(root, 'acp-testbot')] }
}

/** 收尾：把测试里起过的假 dsh 进程全部杀掉，避免赖着不走的残留 */
function reapDsh(b: BotEnv): void {
  for (const l of lifecycle(b)) if (l.event === 'start') { try { process.kill(l.pid, 'SIGKILL') } catch {} }
}

describe('停网关后续修', () => {
  test('B1 已有回复送达后才停：入站 done，重启后不重复回复、模型不再被问一遍', async () => {
    await withBot({ gw: { stop_wait_ms: 8_000 } }, async c => {
      // 模型先发一条「先回一句」（送达），随后的主回复在假 Telegram 上卡 1.5 秒，让这一轮在停网关时仍未结束
      c.tg.faults.push({ method: 'sendMessage', when: p => String(p.text ?? '').includes('收到'), mode: 'slow', delayMs: 1_500, times: 5 })
      const mid = c.tg.pushText(FRIEND, '你好 !slow:300 !tool:reply|{"text":"先回一句"}')
      await until(() => c.tg.sentTo(FRIEND).some(s => (s.text ?? '').includes('先回一句')), '「先回一句」已送达', 20_000)
      const stop = await stopTimed(c.gw)
      expect(stop.code).toBe(0)
      const row = inboundRow(c.b, FRIEND, mid)!
      expect(row.state, `已有回复送达的入站应 done，实得 ${JSON.stringify(row)}`).toBe('done')
      const promptsAfterStop = chatPrompts(c.b).length
      await c.gw.start()
      await sleep(4_000)
      expect(c.tg.sentTo(FRIEND).filter(s => (s.text ?? '').includes('先回一句')), '重启后不能重复回复').toHaveLength(1)
      expect(chatPrompts(c.b).length, '重启后模型不该再收到这条消息').toBe(promptsAfterStop)
      expect(inboundRow(c.b, FRIEND, mid)!.state).toBe('done')
    })
  })

  test('B2 轮卡在准备阶段（语音转写慢于 stop_wait_ms）：停网关期间不再拉起 dsh、不开新轮、没有 preparing/sent 残留', async () => {
    let transcribeCalls = 0
    const bridge = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/transcribe_file') { transcribeCalls++; await sleep(2_000); return Response.json({ text: '今天好累啊' }) }
        return new Response('nf', { status: 404 })
      },
    })
    const stub = stubDsh(4_500)
    try {
      await withBot({ root: stub.root, gw: { stop_wait_ms: 500, dsh_command: stub.dsh_command, voice_bridge_url: `http://127.0.0.1:${bridge.port}` } }, async c => {
        await warmUp(c.tg)
        const startsBefore = dshStarts(c.b)
        const promptsBefore = chatPrompts(c.b).length
        const turnsBefore = turns(c).length
        expect(startsBefore, '前提：预热后假 dsh 只启动过 1 次').toBe(1)
        c.tg.pushVoice(OWNER)
        await until(() => transcribeCalls >= 1, '语音转写已开始', 20_000)
        const stop = await stopTimed(c.gw)
        expect(stop.ms, `前提：停网关耗时(${stop.ms}ms)要长于转写耗时 2000ms，转写完成时网关仍在停止过程中`).toBeGreaterThan(2_300)
        expect(dshStarts(c.b), `假 dsh 启动次数应不变，lifecycle=${JSON.stringify(lifecycle(c.b))}`).toBe(startsBefore)
        expect(chatPrompts(c.b).length, '模型不该收到语音那一轮的 prompt（也不该有摘要轮）').toBe(promptsBefore)
        const open = turns(c).filter(r => r.state === 'preparing' || r.state === 'sent')
        expect(open, `残留未收尾的轮 ${JSON.stringify(open)}`).toEqual([])
        expect(turns(c).filter(r => r.state === 'ok').length, '不该新开出 ok 的轮').toBe(turnsBefore)
      })
    } finally { bridge.stop(true); reapDsh({ acpState: join(stub.root, 'acp-testbot') } as BotEnv) }
  })

  test('B3 stop_wait_ms=15000、轮一直不结束、假 dsh 对关输入和 SIGTERM 都不退出：从 SIGTERM 到进程退出 ≤ 19 秒', async () => {
    const stub = stubDsh(-1)
    const acpBot = { acpState: join(stub.root, 'acp-testbot') } as BotEnv
    try {
      await withBot({ root: stub.root, gw: { stop_wait_ms: 15_000, dsh_command: stub.dsh_command } }, async c => {
        c.tg.pushText(FRIEND, '你好 !hangforever:1:b3')
        await until(() => chatPrompts(c.b).length >= 1 && turns(c).length >= 1, '模型收到 prompt 且账本里有这一轮', 20_000)
        const stop = await stopTimed(c.gw)
      expect(stop.ms, `停止总耗时 ${stop.ms}ms`).toBeLessThanOrEqual(19_000)
      })
    } finally { reapDsh(acpBot) }
  }, 120_000)

  test('B4 停止预算从收到 SIGTERM 起算：停止轮询慢（getUpdates 卡 12 秒）时总耗时仍 ≤ 19 秒', async () => {
    await withBot({ gw: { stop_wait_ms: 15_000 } }, async c => {
      c.tg.pushText(FRIEND, '你好 !hangforever:1:b4')
      await until(() => chatPrompts(c.b).length >= 1 && turns(c).length >= 1, '模型收到 prompt 且账本里有这一轮', 20_000)
      c.tg.faults.push({ method: 'getUpdates', mode: 'slow', delayMs: 12_000, times: 1 })
      await until(() => c.tg.faults.length === 0, '一次 getUpdates 已被卡住', 10_000)
      const stop = await stopTimed(c.gw)
      expect(stop.ms, `停止总耗时 ${stop.ms}ms`).toBeLessThanOrEqual(19_000)
    })
  }, 120_000)

  test('B5 等待期内回复被停止拦下后轮以空内容结束（!emptyafter）：入站 pending、attempts 不变、不是 dead、主人没收到失败通知；同状态目录重启后对方收到回复、入站 done', async () => {
    await withBot({ gw: { stop_wait_ms: 8_000 } }, async c => {
      const mid = c.tg.pushText(FRIEND, '你好 !slow:1500 !emptyafter')
      await until(() => chatPrompts(c.b).length >= 1 && turns(c).length >= 1, '模型收到 prompt 且账本里有这一轮', 20_000)
      const attemptsBefore = inboundRow(c.b, FRIEND, mid)!.attempts
      const stop = await stopTimed(c.gw)
      expect(stop.code).toBe(0)
      expect(c.tg.sentTo(FRIEND).map(s => s.text), '前提：回复被停止拦下，对方此时没收到任何消息').toEqual([])
      const row = inboundRow(c.b, FRIEND, mid)!
      expect(row.state, `不该是 dead/done，实得 ${JSON.stringify(row)}`).toBe('pending')
      expect(row.attempts, `停前 attempts=${attemptsBefore}，停后 attempts=${row.attempts}`).toBe(attemptsBefore)
      const fail = c.tg.sentTo(OWNER).map(s => s.text ?? '').filter(t => /仍然失败|已放弃|重试/.test(t))
      expect(fail, '主人不该收到「重试后仍然失败」类通知').toEqual([])
      await c.gw.start()
      await waitSentText(c.tg, FRIEND, '收到：', 0, 40_000)
      await until(() => inboundRow(c.b, FRIEND, mid)?.state === 'done', '重启后入站落定为 done', 10_000)
      expect(c.tg.sentTo(FRIEND).length, '重启后对方至少收到一条回复').toBeGreaterThanOrEqual(1)
    })
  }, 120_000)

  test('B6 等待期内回复被停止拦下后模型调 stay_silent 结束这一轮（!silentafter）：入站 pending、attempts 不变；同状态目录重启后对方收到回复、入站 done', async () => {
    await withBot({ gw: { stop_wait_ms: 8_000 } }, async c => {
      const mid = c.tg.pushText(FRIEND, '你好 !slow:1500 !silentafter')
      await until(() => chatPrompts(c.b).length >= 1 && turns(c).length >= 1, '模型收到 prompt 且账本里有这一轮', 20_000)
      const attemptsBefore = inboundRow(c.b, FRIEND, mid)!.attempts
      const stop = await stopTimed(c.gw)
      expect(stop.code).toBe(0)
      expect(c.tg.sentTo(FRIEND).map(s => s.text), '前提：回复被停止拦下，对方此时没收到任何消息').toEqual([])
      const row = inboundRow(c.b, FRIEND, mid)!
      expect(row.state, `被拦下的回复不能算"选择不回"，实得 ${JSON.stringify(row)}`).toBe('pending')
      expect(row.attempts, `停前 attempts=${attemptsBefore}，停后 attempts=${row.attempts}`).toBe(attemptsBefore)
      await c.gw.start()
      await waitSentText(c.tg, FRIEND, '收到：', 0, 40_000)
      await until(() => inboundRow(c.b, FRIEND, mid)?.state === 'done', '重启后入站落定为 done', 10_000)
      expect(c.tg.sentTo(FRIEND).length, '重启后对方至少收到一条回复').toBeGreaterThanOrEqual(1)
    })
  }, 120_000)
})
