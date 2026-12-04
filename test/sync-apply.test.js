import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runGit } from '../src/main/sync/git.js'
import { connect, alignRemote, mutateManifest } from '../src/main/sync/repo.js'
import { readManifest, addProfile, setDeviceProfiles } from '../src/main/sync/manifest.js'
import { planSync } from '../src/main/sync/engine.js'
import { applySync } from '../src/main/sync/apply.js'
import { readState } from '../src/main/sync/state.js'

// 整合測試：本機 bare repo 當 remote，兩台模擬裝置各有自己的 ~/.claude、clone、同步狀態，
// 且 home 路徑不同（模擬不同使用者名稱的電腦）。

let root, remote

function makeDevice(name, home) {
  const d = join(root, name)
  mkdirSync(join(d, 'claude'), { recursive: true })
  return {
    id: name,
    home,
    claudeDir: join(d, 'claude'),
    repoDir: join(d, 'sync-repo'),
    statePath: join(d, 'sync-state.json'),
    backupDir: join(d, 'backups', 'run')
  }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cim-apply-test-'))
  remote = join(root, 'remote.git')
  await runGit(['init', '--bare', '-q', remote], root)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function write(p, content) {
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, content)
}
const read = (p) => readFileSync(p, 'utf8')

async function preview(dev) {
  const a = await alignRemote(dev.repoDir)
  assert.ok(a.ok, a.error)
  const { items } = planSync({
    ...dev,
    deviceId: dev.id,
    manifest: readManifest(dev.repoDir),
    state: readState(dev.statePath)
  })
  return Object.fromEntries(items.map((i) => [i.path, i]))
}

function apply(dev, decisions) {
  return applySync({ ...dev, deviceId: dev.id, decisions })
}

// 把預覽中所有「新項目」指派到某 profile（模擬首次同步的批次指派）
async function assignAllNew(dev, profile) {
  const plan = await preview(dev)
  const decisions = {}
  for (const i of Object.values(plan)) {
    if (i.action === 'new') decisions[i.path] = { action: 'new', choice: 'assign', profile }
  }
  return apply(dev, decisions)
}

async function twoDevices() {
  const A = makeDevice('workPC', 'C:\\Users\\alice')
  const B = makeDevice('homePC', 'C:\\Users\\bob')
  assert.ok((await connect({ repoDir: A.repoDir, remoteUrl: remote, deviceId: A.id })).ok)
  assert.ok((await connect({ repoDir: B.repoDir, remoteUrl: remote, deviceId: B.id })).ok)
  return { A, B }
}

// 核心情境：在一台電腦建立的設定，另一台按同步就拿到；拿到後再同步不應再有任何動作
test('A 的設定推送後，B 同步會拉到；之後兩邊都是已同步狀態', async () => {
  const { A, B } = await twoDevices()
  write(join(A.claudeDir, 'CLAUDE.md'), '# rules')
  write(join(A.claudeDir, 'skills', 'release', 'SKILL.md'), 'release v1')
  write(join(A.claudeDir, 'skills', 'release', 'ref', 'x.md'), 'ref')

  const ra = await assignAllNew(A, 'common')
  assert.ok(ra.ok, ra.error)
  assert.equal(ra.counts.push, 2)

  const pb = await preview(B)
  assert.equal(pb['CLAUDE.md'].action, 'pull')
  assert.equal(pb['skills/release'].action, 'pull')
  const rb = await apply(B, {})
  assert.ok(rb.ok, rb.error)
  assert.equal(read(join(B.claudeDir, 'skills', 'release', 'ref', 'x.md')), 'ref')

  for (const dev of [A, B]) {
    const p = await preview(dev)
    assert.ok(
      Object.values(p).every((i) => i.action === 'none'),
      `${dev.id} 應全部為已同步：${JSON.stringify(Object.values(p).map((i) => [i.path, i.action]))}`
    )
  }
})

// 使用者的主要需求：在某台改進 skill 後，其他台同步即取得
test('A 修改 skill 後同步，B 同步會更新到新版本', async () => {
  const { A, B } = await twoDevices()
  write(join(A.claudeDir, 'skills', 'release', 'SKILL.md'), 'v1')
  await assignAllNew(A, 'common')
  await apply(B, {})

  write(join(A.claudeDir, 'skills', 'release', 'SKILL.md'), 'v2')
  const pa = await preview(A)
  assert.equal(pa['skills/release'].action, 'push')
  assert.ok((await apply(A, {})).ok)

  const pb = await preview(B)
  assert.equal(pb['skills/release'].action, 'pull')
  const rb = await apply(B, {})
  assert.ok(rb.ok)
  assert.equal(read(join(B.claudeDir, 'skills', 'release', 'SKILL.md')), 'v2')
  assert.ok(rb.backupDir, '覆寫本機前要備份')
  assert.equal(read(join(rb.backupDir, 'skills', 'release', 'SKILL.md')), 'v1')
})

// 兩邊都改時，未經決定不可覆蓋任何一邊；選擇保留遠端時本機舊版要有備份
test('兩邊都修改 → 衝突；未決定前不動，選保留遠端後本機有備份', async () => {
  const { A, B } = await twoDevices()
  write(join(A.claudeDir, 'CLAUDE.md'), 'base')
  await assignAllNew(A, 'common')
  await apply(B, {})

  write(join(A.claudeDir, 'CLAUDE.md'), 'from A')
  await apply(A, {})
  write(join(B.claudeDir, 'CLAUDE.md'), 'from B')

  const pb = await preview(B)
  assert.equal(pb['CLAUDE.md'].action, 'conflict')
  const undecided = await apply(B, {})
  assert.ok(undecided.ok)
  assert.equal(undecided.pending, 1)
  assert.equal(read(join(B.claudeDir, 'CLAUDE.md')), 'from B', '未決定不可覆蓋')

  const r = await apply(B, { 'CLAUDE.md': { action: 'conflict', choice: 'keep-remote' } })
  assert.ok(r.ok, r.error)
  assert.equal(read(join(B.claudeDir, 'CLAUDE.md')), 'from A')
  assert.equal(read(join(r.backupDir, 'CLAUDE.md')), 'from B')
  assert.equal((await preview(B))['CLAUDE.md'].action, 'none')
})

// 使用者名稱不同的兩台電腦：hook 路徑要換成各自的 home，且之後不會一直被判定為有變更
test('settings 鍵：home 路徑跨機器轉換，同步後雙方穩定為已同步', async () => {
  const { A, B } = await twoDevices()
  const cmdA = `powershell.exe -File "${A.home}\\.claude\\hooks\\notify.ps1"`
  write(join(A.claudeDir, 'settings.json'), JSON.stringify({ hooks: { cmd: cmdA }, theme: 'dark' }))
  write(join(B.claudeDir, 'settings.json'), JSON.stringify({ localOnly: true }))
  const pa = await preview(A)
  const ra = await apply(A, {
    'settings.json#hooks': { action: 'new', choice: 'assign', profile: 'common' },
    'settings.json#theme': { action: 'new', choice: 'ignore' }
  })
  assert.ok(ra.ok, ra.error)
  assert.ok(pa['settings.json#hooks'])

  const repoSettings = JSON.parse(read(join(A.repoDir, 'profiles', 'common', 'settings.json')))
  assert.equal(repoSettings.hooks.cmd, 'powershell.exe -File "{{HOME}}\\.claude\\hooks\\notify.ps1"')
  assert.equal(repoSettings.theme, undefined, 'ignore 的鍵不可進 repo')

  const pb = await preview(B)
  assert.equal(pb['settings.json#hooks'].action, 'pull')
  assert.equal(pb['settings.json#theme'], undefined)
  assert.equal(pb['settings.json#localOnly'].action, 'new')
  assert.ok((await apply(B, {})).ok)

  const bSettings = JSON.parse(read(join(B.claudeDir, 'settings.json')))
  assert.equal(bSettings.hooks.cmd, `powershell.exe -File "${B.home}\\.claude\\hooks\\notify.ps1"`)
  assert.equal(bSettings.localOnly, true, '本機未同步的鍵要保留')
  assert.equal((await preview(B))['settings.json#hooks'].action, 'none')
  assert.equal((await preview(A))['settings.json#hooks'].action, 'none')
})

// 刪除要雙向確認：A 刪了並確認從 repo 刪除，B 也要再確認一次才刪本機
test('A 刪除項目並確認後，B 收到遠端刪除，確認後才刪除本機（並備份）', async () => {
  const { A, B } = await twoDevices()
  write(join(A.claudeDir, 'skills', 'old', 'SKILL.md'), 'old')
  await assignAllNew(A, 'common')
  await apply(B, {})

  rmSync(join(A.claudeDir, 'skills', 'old'), { recursive: true })
  const pa = await preview(A)
  assert.equal(pa['skills/old'].action, 'local-deleted')
  const ra = await apply(A, { 'skills/old': { action: 'local-deleted', choice: 'delete-remote' } })
  assert.ok(ra.ok, ra.error)

  const pb = await preview(B)
  assert.equal(pb['skills/old'].action, 'remote-deleted')
  await apply(B, {})
  assert.ok(existsSync(join(B.claudeDir, 'skills', 'old')), '未確認前不可刪除')
  const rb = await apply(B, { 'skills/old': { action: 'remote-deleted', choice: 'delete-local' } })
  assert.ok(rb.ok)
  assert.equal(existsSync(join(B.claudeDir, 'skills', 'old')), false)
  assert.equal(read(join(rb.backupDir, 'skills', 'old', 'SKILL.md')), 'old')
})

// profile 分組：工作用 skill 不能出現在只訂閱 common 的家裡電腦
test('屬於未訂閱 profile 的項目不會拉到該裝置', async () => {
  const { A, B } = await twoDevices()
  let workId
  await mutateManifest(A.repoDir, (m) => {
    const r = addProfile(m, '工作')
    workId = r.profile.id
    setDeviceProfiles(m, A.id, [workId])
    return { ...r, message: 'add work' }
  })
  write(join(A.claudeDir, 'skills', 'internal', 'SKILL.md'), 'secret-ish')
  write(join(A.claudeDir, 'CLAUDE.md'), 'common rules')
  const pa = await preview(A)
  const ra = await apply(A, {
    'skills/internal': { action: pa['skills/internal'].action, choice: 'assign', profile: workId },
    'CLAUDE.md': { action: pa['CLAUDE.md'].action, choice: 'assign', profile: 'common' }
  })
  assert.ok(ra.ok, ra.error)

  const pb = await preview(B)
  assert.equal(pb['skills/internal'], undefined)
  assert.equal(pb['CLAUDE.md'].action, 'pull')
  await apply(B, {})
  assert.equal(existsSync(join(B.claudeDir, 'skills', 'internal')), false)
})

// 使用者看完預覽後，其他裝置搶先推送了同名項目：舊決策（指派新項目）已不適用，必須要求重新檢查
test('預覽後遠端狀態改變，舊決策失效時要求重新檢查，且不寫入任何東西', async () => {
  const { A, B } = await twoDevices()
  write(join(A.claudeDir, 'skills', 'x', 'SKILL.md'), 'A version')
  write(join(B.claudeDir, 'skills', 'x', 'SKILL.md'), 'B version')

  const pa = await preview(A)
  assert.equal(pa['skills/x'].action, 'new')
  await assignAllNew(B, 'common') // B 搶先

  const r = await apply(A, { 'skills/x': { action: 'new', choice: 'assign', profile: 'common' } })
  assert.equal(r.ok, false)
  assert.equal(r.replan, true)
  assert.equal(read(join(A.claudeDir, 'skills', 'x', 'SKILL.md')), 'A version')
  assert.equal((await preview(A))['skills/x'].action, 'conflict')
})

test('指派到不存在的 profile 會被拒絕', async () => {
  const { A } = await twoDevices()
  write(join(A.claudeDir, 'CLAUDE.md'), 'x')
  const r = await apply(A, { 'CLAUDE.md': { action: 'new', choice: 'assign', profile: 'p-ghost' } })
  assert.equal(r.ok, false)
})
