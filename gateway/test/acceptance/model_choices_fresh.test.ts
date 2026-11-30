// 验收：model-choices-fresh（只依据 .devflow/model-choices-fresh.md 与现有公开接口）
// 现象：providers.json 里某自建供应商的模型被改少、网关已读到并记 config.restart_needed，但 dsh 还在忙、没重启；
// 此时 GET /v1/model 的 choices（以及 /model list）仍列着旧 dsh 进程里的全部旧模型。
// 期望：对网关自管的自建供应商，choices 只保留 providers.json 当前 route.models 里还有的模型，
// 新增而旧 dsh 没有的不补；配置文件路由与内置 deepseek-official 原样不动；choices 形状不变。
// 假 dsh 在启动时读补丁层并据此报可选模型，所以「dsh 没重启」= 它报的仍是启动时的旧路由。
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { DS_KEY, FRIEND, OWNER, chatPrompts, dshStarts, evs, patchRoutes, seedCreds, seedProviders, sleep, until, waitEvent, waitSentText, warmUp, withBot, type BotEnv, type Ctx } from './_acc'

setDefaultTimeout(120_000)

const KEY = 'test-key-7fresh00000000001'
const OLD = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']
const SUBSET = ['a2', 'a5']
const CFG_ROUTES = { myroute: { api: 'openai-completions', baseURL: 'https://r.example.com/v1', apiKeyEnv: 'MYROUTE_KEY', models: [{ id: 'r1', contextWindow: 65536 }, { id: 'r2', contextWindow: 65536 }] } }
const BUILTIN = ['deepseek-flash', 'deepseek-v4-pro', 'other-model']

/** providers.json 里写 bigprov（模型清单可变）+ otherprov（始终不变，用来对照） */
const writeFile = (b: BotEnv, bigModels: string[]) =>
  seedProviders(b.root, [
    { name: 'bigprov', baseURL: 'https://big.example.com/v1', models: bigModels },
    { name: 'otherprov', baseURL: 'https://other.example.com/v1', models: ['o1', 'o2'] },
  ])
const seedAll = (bigModels: string[]) => (b: BotEnv) => {
  writeFile(b, bigModels)
  seedCreds(b.root, { ...DS_KEY, PROVIDER_BIGPROV_KEY: KEY, PROVIDER_OTHERPROV_KEY: KEY })
}

type Choice = { provider: string; model: string }
const getJson = async (gw: Ctx['gw']) => {
  const r = await gw.call('/v1/model')
  expect(r.status, `GET /v1/model 应 200，实得 ${r.status}，正文 ${r.text.slice(0, 300)}`).toBe(200)
  return r.json
}
const modelsOf = (choices: Choice[], provider: string): string[] => choices.filter(c => c.provider === provider).map(c => c.model)
const sorted = (a: string[]) => [...a].sort()

/** 让 dsh 保持忙（朋友私聊里一轮 20 秒的对话；放在朋友的聊天里，主人的 /model 命令不必排队等它），这样 providers.json 变了也不会被重启 */
async function keepDshBusy(tg: Ctx['tg'], b: BotEnv): Promise<void> {
  tg.pushText(FRIEND, '!slow:20000 !say:慢慢聊')
  await until(() => chatPrompts(b).some(p => p.text.includes('!slow:20000')), 'dsh 收到慢的那一轮', 20_000)
}

/** 改写 providers.json 并等网关读到、记下 config.restart_needed；dsh 不重启 */
async function changeFileWhileBusy(b: BotEnv, bigModels: string[]): Promise<void> {
  const reloaded = evs(b, 'providers.reloaded').length
  const needed = evs(b, 'config.restart_needed').length
  writeFile(b, bigModels)
  await until(() => evs(b, 'providers.reloaded').length > reloaded, '网关读到新的 providers.json', 10_000)
  await until(() => evs(b, 'config.restart_needed').length > needed, '网关记下 config.restart_needed', 10_000)
}

/** 预热 → dsh 以旧路由启动 → 占住 dsh → 改文件；返回 dsh 起动次数供核对「没重启」 */
async function oldDshThenChange({ tg, b }: Ctx, newModels: string[]): Promise<number> {
  await warmUp(tg)
  expect(patchRoutes(b).bigprov?.models?.map((m: any) => m.id), '前提：dsh 启动时拿到的是旧的 6 个模型').toEqual(OLD)
  await keepDshBusy(tg, b)
  const starts = dshStarts(b)
  await changeFileWhileBusy(b, newModels)
  return starts
}

describe('改了供应商存的模型后，可选清单立刻跟上', () => {
  test('1. 自建供应商模型改成旧清单的子集、dsh 未重启：choices 里该供应商只剩子集', async () => {
    await withBot({ before: seedAll(OLD) }, async c => {
      const starts = await oldDshThenChange(c, SUBSET)
      const j = await getJson(c.gw)
      expect(dshStarts(c.b), 'dsh 不应被重启').toBe(starts)
      expect(sorted(modelsOf(j.choices, 'bigprov'))).toEqual(SUBSET)
    })
  })

  test('2. route.models 新增了旧 dsh 没有的模型：choices 里不凭空补，只留新旧都有的', async () => {
    await withBot({ before: seedAll(OLD) }, async c => {
      const starts = await oldDshThenChange(c, ['a2', 'a5', 'zz-new'])
      const j = await getJson(c.gw)
      expect(dshStarts(c.b), 'dsh 不应被重启').toBe(starts)
      const got = modelsOf(j.choices, 'bigprov')
      expect(got, 'zz-new 旧 dsh 没有，不应出现').not.toContain('zz-new')
      expect(sorted(got)).toEqual(['a2', 'a5'])
    })
  })

  test('3. 配置文件路由与内置 deepseek-official 的选项不被过滤，另一家没改的自建也原样', async () => {
    await withBot({ brain: { routes: CFG_ROUTES }, before: seedAll(OLD) }, async c => {
      await oldDshThenChange(c, SUBSET)
      const j = await getJson(c.gw)
      expect(sorted(modelsOf(j.choices, 'myroute'))).toEqual(['r1', 'r2'])
      expect(sorted(modelsOf(j.choices, 'deepseek-official'))).toEqual(sorted(BUILTIN))
      expect(sorted(modelsOf(j.choices, 'otherprov'))).toEqual(['o1', 'o2'])
    })
  })

  test('4. /model list 与 GET /v1/model 一致：被删掉的模型都不再列出，只列子集', async () => {
    await withBot({ before: seedAll(OLD) }, async c => {
      await oldDshThenChange(c, SUBSET)
      const k = c.tg.sentTo(OWNER).length
      c.tg.pushText(OWNER, '/model list')
      const text = (await waitSentText(c.tg, OWNER, '能换的模型', k)).text!
      const lines = text.split('\n')
      const at = lines.findIndex(l => l.startsWith('bigprov：'))
      expect(at, `/model list 应列出 bigprov，实得：${text}`).toBeGreaterThanOrEqual(0)
      const listed: string[] = []
      for (const l of lines.slice(at + 1)) { const m = l.match(/^ {2}(?:✅|·) (.+)$/); if (!m) break; listed.push(m[1]!) }
      expect(sorted(listed), `/model list 里 bigprov 的模型，全文：${text}`).toEqual(SUBSET)
      const j = await getJson(c.gw)
      expect(sorted(listed)).toEqual(sorted(modelsOf(j.choices, 'bigprov')))
    })
  })

  test('5. choices 形状不变：顶层仍是 current/config/choices/providers，每项只有 provider 与 model 两个字段', async () => {
    await withBot({ brain: { routes: CFG_ROUTES }, before: seedAll(OLD) }, async c => {
      await oldDshThenChange(c, SUBSET)
      const j = await getJson(c.gw)
      expect(Object.keys(j).sort()).toEqual(['choices', 'config', 'current', 'providers'])
      expect(Array.isArray(j.choices)).toBe(true)
      const builtin = j.choices.find((x: any) => x.provider === 'deepseek-official' && x.model === 'deepseek-flash')
      expect(builtin, '内置的 deepseek-flash 应在 choices 里').toBeTruthy()
      expect(Object.keys(builtin).sort()).toEqual(['model', 'provider'])
      for (const x of j.choices) {
        expect(Object.keys(x).sort(), `choices 项 ${JSON.stringify(x)} 字段集合`).toEqual(['model', 'provider'])
        expect(typeof x.provider).toBe('string')
        expect(typeof x.model).toBe('string')
      }
    })
  })

  test('6. dsh 空闲重启后（假 dsh 返回新路由）：choices 与新的 route.models 一致，含新增、不含已删', async () => {
    await withBot({ before: seedAll(OLD) }, async c => {
      await warmUp(c.tg)
      const starts = dshStarts(c.b)
      const NEW = ['a2', 'a5', 'zz-new']
      writeFile(c.b, NEW)
      await waitEvent(c.b, 'config.restart_needed', () => true, 10_000)
      await waitEvent(c.b, 'dsh.restart_idle', () => true, 20_000)
      await until(() => dshStarts(c.b) > starts && patchRoutes(c.b).bigprov?.models?.length === NEW.length, 'dsh 带新路由重启', 20_000)
      await warmUp(c.tg, '重启后再说一句')
      await sleep(300)
      const j = await getJson(c.gw)
      expect(sorted(modelsOf(j.choices, 'bigprov'))).toEqual(sorted(NEW))
      expect(sorted(modelsOf(j.choices, 'otherprov'))).toEqual(['o1', 'o2'])
    })
  })
})
