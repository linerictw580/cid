import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  isExcluded,
  scanUnits,
  scanRepoUnits,
  toRepoForm,
  fromRepoForm,
  hashPath,
  hashValue,
  writeSettingsKeys,
  readSettings,
  localUnitHash,
  repoUnitHash,
  settingsKeyUnit
} from '../src/main/sync/units.js'

let root

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cim-units-test-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function write(p, content) {
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, content)
}

// ===== 排除清單 =====

// 機密、執行期狀態、帳號同步的 skills 一旦進入 repo 就會外流或與官方同步互相覆寫
test('排除清單：帳號同步 skills、隱藏項目、機密與執行期狀態', () => {
  assert.equal(isExcluded('skills/synced'), true)
  assert.equal(isExcluded('skills/synced/x/SKILL.md'), true)
  assert.equal(isExcluded('skills/.trash'), true)
  assert.equal(isExcluded('.credentials.json'), true)
  assert.equal(isExcluded('projects/foo'), true)
  assert.equal(isExcluded('plugins/cache'), true)
  assert.equal(isExcluded('skills/release'), false)
  assert.equal(isExcluded('skills/synced-notes'), false, '只排除 synced 本身，不排除同前綴名稱')
  assert.equal(isExcluded(settingsKeyUnit('hooks')), false)
})

test('掃描只納入白名單單元，settings 以頂層鍵為單元', () => {
  write(join(root, 'CLAUDE.md'), '# me')
  write(join(root, 'settings.json'), JSON.stringify({ theme: 'dark', model: 'opus' }))
  write(join(root, 'settings.local.json'), '{}')
  write(join(root, 'skills', 'release', 'SKILL.md'), 'x')
  write(join(root, 'skills', 'synced', 'u', 'docx', 'SKILL.md'), 'x')
  write(join(root, 'hooks', 'notify.ps1'), 'x')
  write(join(root, 'projects', 'p', 'a.jsonl'), 'x')
  write(join(root, '.credentials.json'), 'secret')

  const { units, settingsError } = scanUnits(root)
  assert.equal(settingsError, null)
  assert.deepEqual(units.map((u) => u.path).sort(), [
    'CLAUDE.md',
    'hooks/notify.ps1',
    'settings.json#model',
    'settings.json#theme',
    'skills/release'
  ])
  assert.equal(units.find((u) => u.path === 'skills/release').kind, 'dir')
  assert.equal(units.find((u) => u.path === 'hooks/notify.ps1').kind, 'file')
})

// settings.json 壞掉時不能把「讀不到」誤判成「所有鍵都被刪除」
test('settings.json 無法解析時回報錯誤且不產生鍵單元', () => {
  write(join(root, 'settings.json'), '{ broken')
  const { units, settingsError } = scanUnits(root)
  assert.ok(settingsError)
  assert.equal(units.length, 0)
})

test('scanRepoUnits 回報每個單元所屬的 profile，重複出現時列出全部', () => {
  write(join(root, 'profiles', 'common', 'CLAUDE.md'), 'a')
  write(join(root, 'profiles', 'p-work', 'skills', 'release', 'SKILL.md'), 'b')
  write(join(root, 'profiles', 'p-home', 'skills', 'release', 'SKILL.md'), 'c')
  write(join(root, 'profiles', 'common', 'settings.json'), JSON.stringify({ theme: 'dark' }))

  const m = scanRepoUnits(root)
  assert.deepEqual(m.get('CLAUDE.md').profiles, ['common'])
  assert.deepEqual(m.get('settings.json#theme').profiles, ['common'])
  assert.deepEqual(m.get('skills/release').profiles.sort(), ['p-home', 'p-work'])
})

// ===== 路徑範本化 =====

const HOME_A = 'C:\\Users\\Lineric_Lin'
const HOME_B = 'C:\\Users\\bob'

// 實際案例：hook 指令寫死 home 路徑，換到使用者名稱不同的電腦必須仍可用
test('hook 指令的 home 路徑換到另一台電腦會變成該機的路徑', () => {
  const hooks = {
    Notification: [
      {
        hooks: [
          {
            type: 'command',
            command: `powershell.exe -File "${HOME_A}\\.claude\\hooks\\notify.ps1"`
          }
        ]
      }
    ]
  }
  const repo = toRepoForm(hooks, HOME_A)
  assert.equal(
    repo.Notification[0].hooks[0].command,
    'powershell.exe -File "{{HOME}}\\.claude\\hooks\\notify.ps1"'
  )
  const onB = fromRepoForm(repo, HOME_B)
  assert.equal(
    onB.Notification[0].hooks[0].command,
    `powershell.exe -File "${HOME_B}\\.claude\\hooks\\notify.ps1"`
  )
  assert.deepEqual(fromRepoForm(repo, HOME_A), hooks, '同一台電腦來回轉換必須還原')
})

test('範本化支援正斜線寫法、不分大小寫，且只替換完整路徑段', () => {
  assert.equal(toRepoForm('c:/users/lineric_lin/x', HOME_A), '{{HOME}}/x')
  assert.equal(fromRepoForm('{{HOME}}/x', HOME_B), 'C:/Users/bob/x')
  assert.equal(toRepoForm('C:\\Users\\Lineric_Linx\\a', HOME_A), 'C:\\Users\\Lineric_Linx\\a')
  assert.equal(toRepoForm('C:\\Users\\林二\\a', 'C:\\Users\\林'), 'C:\\Users\\林二\\a')
  assert.equal(toRepoForm(HOME_A, HOME_A), '{{HOME}}')
  assert.equal(toRepoForm(42, HOME_A), 42)
})

// ===== hash =====

// 目錄 hash 必須只取決於內容，不受檔案系統列舉順序影響；任何內容 / 檔名變動都要反映
test('目錄 hash 反映內容與檔名變動，檔案與目錄不會互撞', () => {
  const d = join(root, 'skill')
  write(join(d, 'SKILL.md'), 'hello')
  write(join(d, 'ref', 'a.md'), 'a')
  const h1 = hashPath(d)
  assert.equal(hashPath(d), h1)

  write(join(d, 'ref', 'a.md'), 'A')
  const h2 = hashPath(d)
  assert.notEqual(h2, h1)

  rmSync(join(d, 'ref', 'a.md'))
  write(join(d, 'ref', 'b.md'), 'A')
  assert.notEqual(hashPath(d), h2)

  assert.equal(hashPath(join(root, 'missing')), null)
})

test('settings 鍵值 hash 不受物件鍵順序影響', () => {
  assert.equal(hashValue({ a: 1, b: [1, 2] }), hashValue({ b: [1, 2], a: 1 }))
  assert.notEqual(hashValue({ a: 1 }), hashValue({ a: 2 }))
  assert.notEqual(hashValue([1, 2]), hashValue([2, 1]), '陣列順序有意義')
  assert.equal(hashValue(undefined), null)
})

// 兩台使用者名稱不同的電腦，套用同一份設定後必須判定為「已同步」，否則每次同步都會誤報變更
test('不同 home 的兩台電腦，同一份 settings 鍵的本機 hash 與 repo hash 一致', () => {
  const value = { command: `${HOME_A}\\.claude\\hooks\\n.ps1` }
  const repoDir = join(root, 'repo')
  write(
    join(repoDir, 'profiles', 'common', 'settings.json'),
    JSON.stringify({ hooks: toRepoForm(value, HOME_A) })
  )
  const unit = settingsKeyUnit('hooks')
  const repoHash = repoUnitHash(repoDir, 'common', unit)

  const onA = localUnitHash(root, unit, { settings: { hooks: value }, home: HOME_A })
  const onB = localUnitHash(root, unit, {
    settings: { hooks: fromRepoForm(toRepoForm(value, HOME_A), HOME_B) },
    home: HOME_B
  })
  assert.equal(onA, repoHash)
  assert.equal(onB, repoHash)
  assert.equal(localUnitHash(root, unit, { settings: {}, home: HOME_A }), null)
})

// ===== settings 鍵級寫入 =====

// 拉取時只能動被同步的鍵，本機其他鍵（不同步 / 機器特定）與順序都要保留
test('writeSettingsKeys 只改指定鍵，保留其他鍵與順序，undefined 代表刪除', () => {
  write(join(root, 'settings.json'), JSON.stringify({ a: 1, local: 'keep', b: 2 }))
  assert.ok(writeSettingsKeys(root, { b: 3, a: undefined, c: 4 }).ok)
  const text = readFileSync(join(root, 'settings.json'), 'utf8')
  assert.deepEqual(Object.keys(JSON.parse(text)), ['local', 'b', 'c'])
  assert.deepEqual(readSettings(root).data, { local: 'keep', b: 3, c: 4 })
})

test('writeSettingsKeys 遇到損毀的 settings.json 拒絕寫入', () => {
  write(join(root, 'settings.json'), '{ broken')
  assert.equal(writeSettingsKeys(root, { a: 1 }).ok, false)
  assert.equal(readFileSync(join(root, 'settings.json'), 'utf8'), '{ broken')
})
