// 网关会拉起的 Python 脚本在仓内都得真的存在（legacy-stack-removal D4）：
// 删旧栈时删错一个文件，launchd 或网关要到运行时才报「找不到脚本」，这里提前在单测里拦住。
// 覆盖四处：install-shared 的 SHARED、导演的启动项、生活动作（life/actions.ts）、作息查询（life/situation.ts）。
// 后两处的脚本路径写在方法体里，不跑网关就拿不到，这里从源码里按 join(...) 的写法抽出来。
import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'fs'
import { join, resolve } from 'path'
import { directorAgent, SHARED } from '../../src/autostart'

const REPO = resolve(import.meta.dir, '..', '..', '..')
const missing = (rels: string[]) => rels.filter(r => !existsSync(join(REPO, r)))

test('SHARED 每一项的脚本在仓内都存在', () => {
  const rels = SHARED.map(j => j.script[0])
  expect(rels.length).toBeGreaterThan(0)
  expect(missing(rels)).toEqual([])
})

test('导演启动项指向的脚本在仓内存在', () => {
  const a = directorAgent({ python: 'p', repo: REPO, chatId: '1', root: '/h', env: {} })
  expect(a.args[1].startsWith(REPO)).toBe(true)
  expect(existsSync(a.args[1])).toBe(true)
})

test('生活动作拉起的 scripts/ 下脚本在仓内都存在', () => {
  const src = readFileSync(join(REPO, 'gateway', 'src', 'life', 'actions.ts'), 'utf8')
  const rels = [...src.matchAll(/join\(scripts, '([^']+\.py)'\)/g)].map(m => join('scripts', m[1]))
  // 抽取写法失效时宁可失败，不许变成「什么都没抽到所以全过」
  for (const name of ['recent_moments.py', 'moment_like.py', 'moment_reply.py', 'bot_post_moment.py',
    'moment_set_image.py', 'moment_delete_comment.py']) expect(rels).toContain(join('scripts', name))
  expect(missing(rels)).toEqual([])
})

test('作息查询拉起的 hang_situation.py 在仓内存在', () => {
  const src = readFileSync(join(REPO, 'gateway', 'src', 'life', 'situation.ts'), 'utf8')
  const rels = [...src.matchAll(/join\(REPO_ROOT, '([^']+\.py)'\)/g)].map(m => m[1])
  expect(rels).toEqual(['hang_situation.py'])
  expect(missing(rels)).toEqual([])
})
