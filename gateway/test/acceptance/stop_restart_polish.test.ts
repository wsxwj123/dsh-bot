// 验收：stop-restart-polish（任务文件 .devflow/stop-restart-polish.md 条目 1-4）。
// 黑盒：配置文件起网关子进程、发 SIGTERM、看账本（只读）、假 Telegram 收到的消息、假 dsh 的启动记录与 prompt/配置调用记录。
// 条目 1：需要重启 dsh 时两个聊天同时开轮 → 只重启一次、不互相干等 30 秒、不把别人的轮记成崩溃。
// 条目 2：停止等待期内一轮以普通错误结束、次数已到上限 → 不判 dead、不通知、attempts 不变；平时到上限照旧判 dead。
// 条目 3：当前模型是旧 dsh 没有的新模型、尚未重启时打开「思考强度」→ 不报错、不向旧 dsh 试探；旧 dsh 里有的模型照常列档位。
// 条目 4（别的聊天的新记忆水位 / 迟到反应的回退）：黑盒下观测不到，未写用例（见交付报告）。
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  DS_KEY, FRIEND, OWNER, chatPrompts, configCalls, dshStarts, evs, inboundRow, labels, lifecycle, openModelMenu, openProviderMenu, patchRoutes,
  q, seedCreds, seedProviders, sleep, until, waitSentText, waitText, warmUp, withBot, type BotEnv, type Ctx,
} from './_acc'

setDefaultTimeout(150_000)

const THIRD = 5550003
const ACCESS = { allowFrom: [String(OWNER), String(FRIEND), String(THIRD)] }
const KEY = 'test-key-7polish0000000001'
const OLD = ['a1', 'a2']
const FAIL_NOTICE = /仍然失败|已放弃|重试/
const turns = (c: Ctx) => q<Record<string, any>>(c.b, 'SELECT * FROM turns ORDER BY id')

const writeFile = (b: BotEnv, models: string[], efforts?: Record<string, unknown>) =>
  seedProviders(b.root, [{ name: 'bigprov', baseURL: 'https://big.example.com/v1', models: models.map(id => ({ id, contextWindow: 1048576, ...(efforts ? { reasoningEfforts: efforts } : {}) })) }])
const seedAll = (efforts?: Record<string, unknown>) => (b: BotEnv) => {
  writeFile(b, OLD, efforts)
  seedCreds(b.root, { ...DS_KEY, PROVIDER_BIGPROV_KEY: KEY, PROVIDER_NEWPROV_KEY: KEY })
}
/** 旧 dsh 启动之后才新加一家 newprov（旧 dsh 里没有这家） */
const addNewProv = (b: BotEnv) =>
  seedProviders(b.root, [
    { name: 'bigprov', baseURL: 'https://big.example.com/v1', models: [...OLD, 'zz-new'] },
    { name: 'newprov', baseURL: 'https://new.example.com/v1', models: ['n1'] },
  ])

/** /provider → 切到这家 → bigprov → 点模型；返回结果文字 */
async function pickViaMenu(c: Ctx, model: string, prov = 'bigprov'): Promise<string> {
  const { tg } = c
  const m = await openProviderMenu(tg)
  tg.clickButton(OWNER, OWNER, m.messageId, '切到这家')
  await waitText(tg, OWNER, m.messageId, t => t === '【系统】切到哪家？（✅ 是现在用的）', '切到哪家')
  const bigBtn = labels(tg, m.messageId).find(l => l === prov || l.endsWith(` ${prov}`) || l.startsWith(`${prov} `)) ?? prov
  tg.clickButton(OWNER, OWNER, m.messageId, bigBtn)
  await waitText(tg, OWNER, m.messageId, t => t === `【系统】「${prov}」的模型（✅ 是现在用的）：`, `${prov} 模型列表`)
  tg.clickButton(OWNER, OWNER, m.messageId, model)
  return waitText(tg, OWNER, m.messageId, t => t.startsWith('【系统】已换成'), `切换到 ${model} 的结果`)
}

/**
 * 旧 dsh 以 a1、a2 启动 → 主人经菜单选 a1 → 第三个人占住 dsh（一轮慢对话，不让它空闲重启）→ providers.json 改成 newModels，
 * 等网关记下 config.restart_needed。dsh 此刻未重启。返回此时 dsh 启动次数。
 */
async function oldDshBusyThenChange(c: Ctx, newModels: string[], busyMs: number, efforts?: Record<string, unknown>, write?: (b: BotEnv) => void): Promise<number> {
  await warmUp(c.tg)
  expect(patchRoutes(c.b).bigprov?.models?.map((m: any) => m.id), '前提：dsh 启动时拿到的是旧模型').toEqual(OLD)
  await pickViaMenu(c, 'a1')
  c.tg.pushText(THIRD, `!slow:${busyMs} !say:慢慢聊`)
  await until(() => chatPrompts(c.b).some(p => p.text.includes(`!slow:${busyMs}`)), 'dsh 收到慢的那一轮', 20_000)
  const reloaded = evs(c.b, 'providers.reloaded').length
  const needed = evs(c.b, 'config.restart_needed').length
  if (write) write(c.b); else writeFile(c.b, newModels, efforts)
  await until(() => evs(c.b, 'providers.reloaded').length > reloaded, '网关读到新的 providers.json', 10_000)
  await until(() => evs(c.b, 'config.restart_needed').length > needed, '网关记下 config.restart_needed', 10_000)
  return dshStarts(c.b)
}

/** 两个聊天几乎同时各发一条，等两边都收到回复（最多 45 秒）；返回各自耗时（没等到为 null） */
async function twoAtOnce(c: Ctx, tag: string): Promise<{ owner: number | null; friend: number | null; ownerMid: number; friendMid: number }> {
  const t0 = Date.now()
  const ownerMid = c.tg.pushText(OWNER, `${tag} 主人说`)
  const friendMid = c.tg.pushText(FRIEND, `${tag} 对方说`)
  const wait = async (chat: number, needle: string) => {
    try { await waitSentText(c.tg, chat, needle, 0, 45_000); return Date.now() - t0 } catch { return null }
  }
  const [owner, friend] = await Promise.all([wait(OWNER, `收到：${tag} 主人说`), wait(FRIEND, `收到：${tag} 对方说`)])
  return { owner, friend, ownerMid, friendMid }
}

function expectCleanTwoTurn(c: Ctx, starts: number, r: Awaited<ReturnType<typeof twoAtOnce>>): void {
  expect(r.owner, '主人的消息应在 25 秒内收到回复（别互等 30 秒）').not.toBeNull()
  expect(r.friend, '对方的消息应在 25 秒内收到回复（别互等 30 秒）').not.toBeNull()
  expect(r.owner!, `主人等了 ${r.owner}ms`).toBeLessThan(25_000)
  expect(r.friend!, `对方等了 ${r.friend}ms`).toBeLessThan(25_000)
  expect(dshStarts(c.b), `两个聊天同时要重启应合并成一次，lifecycle=${JSON.stringify(lifecycle(c.b))}`).toBe(starts + 1)
  expect(turns(c).filter(t => t.state === 'crashed'), '不该有轮被记成 crashed').toEqual([])
  expect(inboundRow(c.b, OWNER, r.ownerMid)?.attempts, '主人入站 attempts 不变').toBe(0)
  expect(inboundRow(c.b, FRIEND, r.friendMid)?.attempts, '对方入站 attempts 不变').toBe(0)
}

describe('条目 1：同时要重启 dsh，合并成一次、不白等', () => {
  test('P1a 旧 dsh 启动后 providers.json 新加了一家 newprov，主人选了它，主人与对方同时发消息：dsh 只重启一次，两边都在 25 秒内收到回复，没有 crashed 的轮，attempts 不变', async () => {
    await withBot({ before: seedAll(), access: ACCESS }, async c => {
      const starts = await oldDshBusyThenChange(c, [], 8_000, undefined, addNewProv)
      await pickViaMenu(c, 'n1', 'newprov')
      const r = await twoAtOnce(c, 'P1a')
      expectCleanTwoTurn(c, starts, r)
    })
  })

  test('P1b 主人选了旧 dsh 没有的模型 zz-new，主人与对方同时发消息：dsh 只重启一次，两边都在 25 秒内收到回复，没有 crashed 的轮，attempts 不变', async () => {
    await withBot({ before: seedAll(), access: ACCESS }, async c => {
      const starts = await oldDshBusyThenChange(c, [...OLD, 'zz-new'], 8_000)
      await pickViaMenu(c, 'zz-new')
      const r = await twoAtOnce(c, 'P1b')
      expectCleanTwoTurn(c, starts, r)
    })
  })
})

describe('条目 2：停止期间以普通错误结束，次数到上限也不判 dead', () => {
  test('P2 前两次尝试已出错（再错一次就到上限判 dead），第三次尝试在停止等待期内出错结束：入站 pending、不是 dead、attempts 不变、主人没收到失败通知；重启后对方收到回复', async () => {
    await withBot({ gw: { stop_wait_ms: 8_000, retry_backoff_ms: [50, 3_000] }, access: ACCESS }, async c => {
      const mid = c.tg.pushText(FRIEND, '你好 !err:3:p2')
      await until(() => turns(c).filter(t => t.state === 'error').length >= 2, '前两次尝试已出错、第三次在退避等待中', 20_000)
      const attemptsBefore = inboundRow(c.b, FRIEND, mid)!.attempts
      const p = c.gw.proc!
      p.kill('SIGTERM')
      const guard = setTimeout(() => p.kill('SIGKILL'), 30_000)
      await p.exited
      clearTimeout(guard)
      c.gw.proc = null
      const row = inboundRow(c.b, FRIEND, mid)!
      expect(row.state, `不该是 dead/done，实得 ${JSON.stringify(row)}`).toBe('pending')
      expect(row.attempts, `停前 attempts=${attemptsBefore}，停后 attempts=${row.attempts}`).toBe(attemptsBefore)
      expect(c.tg.sentTo(OWNER).map(s => s.text ?? '').filter(t => FAIL_NOTICE.test(t)), '主人不该收到「重试后仍然失败」类通知').toEqual([])
      await c.gw.start()
      await waitSentText(c.tg, FRIEND, '收到：', 0, 40_000)
      await until(() => inboundRow(c.b, FRIEND, mid)?.state === 'done', '重启后入站落定为 done', 10_000)
    })
  })

  test('P3 回归：平时（未停止）一直出错到上限：入站判 dead，主人收到「仍然失败」通知', async () => {
    await withBot({ access: ACCESS }, async c => {
      const mid = c.tg.pushText(FRIEND, '你好 !err:50:p3')
      await until(() => inboundRow(c.b, FRIEND, mid)?.state === 'dead', '入站判为 dead', 40_000)
      expect(turns(c).filter(t => t.state === 'error').length, '默认重试 2 次：共 3 次尝试都出错后才放弃').toBe(3)
      await until(() => c.tg.sentTo(OWNER).some(s => FAIL_NOTICE.test(s.text ?? '')), '主人收到失败通知', 10_000)
    })
  })
})

describe('条目 3：思考强度菜单', () => {
  /**
   * 打开 /model → 点「思考强度」。菜单被编辑成别的内容、或主人收到新消息，都算回应；回应出现后再等 1 秒收齐。
   * 返回 text（第一条回应）、all（回应全部，用来查错误字样）；20 秒没回应则 text 为 null。
   */
  async function openEffort(c: Ctx): Promise<{ mid: number; text: string | null; all: string }> {
    const m = await openModelMenu(c.tg)
    const k = c.tg.sentTo(OWNER).length
    c.tg.clickButton(OWNER, OWNER, m.messageId, '思考强度')
    const collect = () => {
      const out: string[] = []
      const t = c.tg.textOf(OWNER, m.messageId)
      if (t !== undefined && t !== m.text) out.push(t)
      for (const x of c.tg.sentTo(OWNER).slice(k)) if (x.text) out.push(x.text)
      return out
    }
    try { await until(() => collect().length > 0, '思考强度的回应', 20_000) } catch { return { mid: m.messageId, text: null, all: '' } }
    await sleep(1_000)
    const all = collect()
    return { mid: m.messageId, text: all[0]!, all: all.join('\n') }
  }
  const ERR_WORDS = /暂时问不到|没成功|失败|出错|错误/

  test('P4a 主人选了旧 dsh 没有的 zz-new、dsh 未重启：打开「思考强度」不出现错误提示', async () => {
    await withBot({ before: seedAll(), access: ACCESS }, async c => {
      await oldDshBusyThenChange(c, [...OLD, 'zz-new'], 25_000)
      await pickViaMenu(c, 'zz-new')
      const { text, all } = await openEffort(c)
      expect(text, '菜单应有回应').not.toBeNull()
      expect(all, `不该有错误提示，实得：${all}`).not.toMatch(ERR_WORDS)
      expect(text!.startsWith('【系统】'), `应是一句正常的系统说明，实得：${text}`).toBe(true)
    })
  })

  test('P4b 同上：旧 dsh 没有收到任何针对 zz-new 的 set_config_option 调用', async () => {
    await withBot({ before: seedAll(), access: ACCESS }, async c => {
      await oldDshBusyThenChange(c, [...OLD, 'zz-new'], 25_000)
      await pickViaMenu(c, 'zz-new')
      const { text } = await openEffort(c)
      expect(text, '菜单应有回应').not.toBeNull()
      await sleep(500)
      const zz = configCalls(c.b).filter(x => x.value.includes('zz-new'))
      expect(zz, `旧 dsh 不该被试探 zz-new，实得 ${JSON.stringify(zz)}`).toEqual([])
    })
  })

  test('P4c 同上：回一句说明新模型要等下一条消息重启后才能调思考强度', async () => {
    await withBot({ before: seedAll(), access: ACCESS }, async c => {
      await oldDshBusyThenChange(c, [...OLD, 'zz-new'], 25_000)
      await pickViaMenu(c, 'zz-new')
      const { text, all } = await openEffort(c)
      expect(text, '菜单应有回应').not.toBeNull()
      expect(all, `应提到重启，实得：${all}`).toMatch(/重启/)
    })
  })

  test('P5 回归：当前模型 a1 旧 dsh 里就有且声明了 low/high 档位：「思考强度」页照常列出档位', async () => {
    await withBot({ before: seedAll({ low: {}, high: {} }), access: ACCESS }, async c => {
      await oldDshBusyThenChange(c, [...OLD, 'zz-new'], 25_000, { low: {}, high: {} })
      const { text, mid } = await openEffort(c)
      expect(text, '菜单应有回应').not.toBeNull()
      expect(text!, `应是档位页，实得：${text}`).toMatch(/^【系统】思考强度（现在：/)
      const ls = labels(c.tg, mid).map(l => l.replace(/✅\s*/g, '').trim())
      expect(ls, `按钮 ${JSON.stringify(ls)}`).toContain('低')
      expect(ls, `按钮 ${JSON.stringify(ls)}`).toContain('高')
    })
  })
})
