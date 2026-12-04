import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { classify, planSync, summarize } from '../src/main/sync/engine.js'
import { defaultManifest, addProfile, registerDevice, setDeviceProfiles } from '../src/main/sync/manifest.js'
import { hashPath, hashValue, toRepoForm, settingsKeyUnit } from '../src/main/sync/units.js'

// ===== 判定表（docs/sync-design.md §5.2）=====
// 這張表決定「誰覆蓋誰」。任何一列判錯都可能靜默覆蓋使用者在某台電腦上的修改，
// 所以每一列都獨立驗證。符號：a / b / c 為不同內容的 hash，null 為不存在。

const SUB = new Set(['common', 'work'])
const sub = (o) => classify({ subscribed: SUB, repoProfiles: ['common'], ...o })

test('已訂閱：L = R 視為已同步（含從未同步過但內容剛好相同）', () => {
  assert.equal(sub({ L: 'a', R: 'a', B: 'a' }).action, 'none')
  assert.equal(sub({ L: 'a', R: 'a', B: null }).action, 'none')
  assert.equal(sub({ L: 'a', R: 'a', B: 'b' }).action, 'none')
})

test('已訂閱：只有遠端變 → 拉取；只有本機變 → 推送', () => {
  assert.equal(sub({ L: null, R: 'a', B: null }).action, 'pull', '遠端新增')
  assert.equal(sub({ L: 'a', R: 'b', B: 'a' }).action, 'pull', '遠端修改')
  assert.equal(sub({ L: 'b', R: 'a', B: 'a' }).action, 'push', '本機修改')
})

// 兩邊都動過時絕不能自動選邊，否則會丟掉其中一台的修改
test('已訂閱：兩邊都改了 → 衝突', () => {
  const both = sub({ L: 'b', R: 'c', B: 'a' })
  assert.equal(both.action, 'conflict')
  assert.deepEqual(both.options, ['keep-local', 'keep-remote'])

  const bothNew = sub({ L: 'a', R: 'b', B: null })
  assert.equal(bothNew.action, 'conflict', '兩台各自新增同名項目')

  const delVsEdit = sub({ L: null, R: 'b', B: 'a' })
  assert.equal(delVsEdit.action, 'conflict', '本機刪除、遠端修改')
  assert.deepEqual(delVsEdit.options, ['keep-remote', 'delete-remote'])
})

// 刪除不可逆，一律交給使用者確認
test('已訂閱：本機刪除、遠端未變 → 刪除確認', () => {
  const r = sub({ L: null, R: 'a', B: 'a' })
  assert.equal(r.action, 'local-deleted')
  assert.deepEqual(r.options, ['delete-remote', 'keep-remote'])
})

test('不在 repo：遠端刪除需確認；遠端刪除但本機有改 → 衝突；兩邊都刪 → 無動作', () => {
  const none = (o) => classify({ subscribed: SUB, repoProfiles: [], ...o })
  const rd = none({ L: 'a', B: 'a', prevProfile: 'work' })
  assert.equal(rd.action, 'remote-deleted')
  assert.equal(rd.profile, 'work', '保留時要推回原本的 profile')
  assert.equal(none({ L: 'b', B: 'a' }).action, 'conflict')
  assert.equal(none({ L: null, B: 'a' }).action, 'none')
})

// 新項目要先讓使用者決定歸屬，不能自動推到所有裝置
test('不在 repo、從未同步、本機有 → 新項目，等待指派', () => {
  const r = classify({ subscribed: SUB, repoProfiles: [], L: 'a', B: null })
  assert.equal(r.action, 'new')
  assert.deepEqual(r.options, ['assign', 'ignore'])
})

// 例：家裡電腦有自己的 release skill，但 repo 裡的 release 屬於工作 profile
test('屬於未訂閱 profile：本機同名但從未同步 → 只提示，不覆蓋也不推送', () => {
  const r = classify({ subscribed: SUB, repoProfiles: ['home'], L: 'a', R: 'b', B: null })
  assert.equal(r.action, 'name-taken')
  assert.equal(r.profile, 'home')
})

// 例：項目從 common 移到 work，家裡電腦（未訂閱 work）上的那份不再生效
test('屬於未訂閱 profile 但曾同步過 → 不再套用，需確認刪除或保留', () => {
  const clean = classify({ subscribed: SUB, repoProfiles: ['home'], L: 'a', R: 'a', B: 'a' })
  assert.equal(clean.action, 'not-applicable')
  assert.equal(clean.modified, false)
  const dirty = classify({ subscribed: SUB, repoProfiles: ['home'], L: 'b', R: 'a', B: 'a' })
  assert.equal(dirty.modified, true, '本機有修改要特別標示')
})

test('ignored 一律略過；同時出現在多個 profile 標為異常', () => {
  assert.equal(classify({ subscribed: SUB, repoProfiles: ['common'], L: 'a', R: 'b', B: null, ignored: true }).action, 'skip')
  assert.equal(classify({ subscribed: SUB, repoProfiles: ['common', 'work'], L: 'a', B: null }).action, 'duplicate')
})

// ===== planSync：實際目錄 =====

let root, claude, repo

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cim-engine-test-'))
  claude = join(root, 'claude')
  repo = join(root, 'repo')
  mkdirSync(claude)
  mkdirSync(repo)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function write(p, content) {
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, content)
}

const HOME = 'C:\\Users\\me'

function setup() {
  const m = defaultManifest()
  const work = addProfile(m, '工作').profile
  const home = addProfile(m, '家裡').profile
  registerDevice(m, 'pc')
  setDeviceProfiles(m, 'pc', [work.id])
  return { m, work: work.id, home: home.id }
}

test('planSync 綜合案例：各類單元得到正確判定', () => {
  const { m, work, home } = setup()
  m.ignored = ['skills/scratch']

  // common 的 settings 鍵：本機值含 home 路徑，repo 為範本化形式 → 已同步
  const hooks = { cmd: `${HOME}\\.claude\\hooks\\n.ps1` }
  write(join(claude, 'settings.json'), JSON.stringify({ hooks, theme: 'light' }))
  write(
    join(repo, 'profiles', 'common', 'settings.json'),
    JSON.stringify({ hooks: toRepoForm(hooks, HOME), theme: 'dark' })
  )
  // work 的 skill：只在 repo → 拉取
  write(join(repo, 'profiles', work, 'skills', 'release', 'SKILL.md'), 'r')
  // home 的 skill：本機有同名、從未同步 → name-taken
  write(join(repo, 'profiles', home, 'skills', 'notes', 'SKILL.md'), 'n1')
  write(join(claude, 'skills', 'notes', 'SKILL.md'), 'n2')
  // 本機新 skill → new；被 ignore 的 → 不列出；帳號同步的 → 不列出
  write(join(claude, 'skills', 'mine', 'SKILL.md'), 'x')
  write(join(claude, 'skills', 'scratch', 'SKILL.md'), 'x')
  write(join(claude, 'skills', 'synced', 'u', 'docx', 'SKILL.md'), 'x')
  // CLAUDE.md：上次同步後本機有修改 → push
  write(join(repo, 'profiles', 'common', 'CLAUDE.md'), 'v1')
  write(join(claude, 'CLAUDE.md'), 'v2')
  const baseHash = hashPath(join(repo, 'profiles', 'common', 'CLAUDE.md'))

  // theme：上次同步時是 dark，本機改成 light → push
  const state = {
    units: {
      'CLAUDE.md': { hash: baseHash, profile: 'common' },
      [settingsKeyUnit('theme')]: { hash: hashValue('dark'), profile: 'common' }
    }
  }

  const { items, settingsError } = planSync({
    claudeDir: claude,
    repoDir: repo,
    home: HOME,
    deviceId: 'pc',
    manifest: m,
    state
  })
  assert.equal(settingsError, null)
  const act = Object.fromEntries(items.map((i) => [i.path, i.action]))
  assert.deepEqual(act, {
    'CLAUDE.md': 'push',
    'settings.json#hooks': 'none',
    'settings.json#theme': 'push',
    'skills/mine': 'new',
    'skills/notes': 'name-taken',
    'skills/release': 'pull'
  })
  assert.deepEqual(summarize(items), { push: 2, pull: 1, inSync: 1, decisions: 1, notices: 1 })
})

// settings.json 暫時損毀（例如手動編輯到一半）時，若當成「所有鍵被刪除」，
// 同步就會提議把 repo 裡的設定全刪掉
test('本機 settings.json 損毀時，settings 單元標為錯誤而非刪除', () => {
  const { m } = setup()
  write(join(claude, 'settings.json'), '{ broken')
  write(join(repo, 'profiles', 'common', 'settings.json'), JSON.stringify({ theme: 'dark' }))
  const state = { units: { 'settings.json#theme': { hash: 'sha256:x', profile: 'common' } } }
  const { items, settingsError } = planSync({
    claudeDir: claude,
    repoDir: repo,
    home: HOME,
    deviceId: 'pc',
    manifest: m,
    state
  })
  assert.ok(settingsError)
  assert.deepEqual(
    items.map((i) => [i.path, i.action]),
    [['settings.json#theme', 'error']]
  )
})
