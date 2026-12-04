import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runGit } from '../src/main/sync/git.js'
import { readManifest, addProfile, registerDevice } from '../src/main/sync/manifest.js'
import {
  connect,
  commitMutation,
  mutateManifest,
  profileIsEmpty
} from '../src/main/sync/repo.js'

// 整合測試：以本機 bare repo 當 remote，兩個 clone 目錄模擬兩台裝置。

let root, remote, devA, devB

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cim-sync-test-'))
  remote = join(root, 'remote.git')
  devA = join(root, 'devA', 'sync-repo')
  devB = join(root, 'devB', 'sync-repo')
  mkdirSync(join(root, 'devA'))
  mkdirSync(join(root, 'devB'))
  await runGit(['init', '--bare', '-q', remote], root)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

test('空 repo 首次連線會初始化 v2 manifest，第二台裝置連線只註冊自己', async () => {
  const a = await connect({ repoDir: devA, remoteUrl: remote, deviceId: 'workDesktop' })
  assert.ok(a.ok, a.error)
  const b = await connect({ repoDir: devB, remoteUrl: remote, deviceId: 'homePC' })
  assert.ok(b.ok, b.error)

  const m = readManifest(devB)
  assert.equal(m.schemaVersion, 2)
  assert.deepEqual(
    m.profiles.map((p) => p.id),
    ['common']
  )
  assert.deepEqual(
    m.devices.map((d) => d.id),
    ['workDesktop', 'homePC']
  )
})

// 重新連線（例如重灌 CIM）不應產生多餘 commit 或重複裝置
test('同一裝置重新連線不產生變更', async () => {
  await connect({ repoDir: devA, remoteUrl: remote, deviceId: 'pc' })
  const again = await connect({ repoDir: devA, remoteUrl: remote, deviceId: 'pc' })
  assert.ok(again.ok)
  assert.equal(again.noChange, true)
})

// v1 repo 的內容格式不相容，未經使用者確認不可清空遠端 repo
test('遇到 v1 repo 先回報 legacy，確認後才清空並重新初始化', async () => {
  const seed = join(root, 'seed')
  await runGit(['clone', '-q', remote, seed], root)
  writeFileSync(join(seed, 'cim-sync.json'), JSON.stringify({ schemaVersion: 1, devices: [], items: {} }))
  mkdirSync(join(seed, 'shared'))
  writeFileSync(join(seed, 'shared', 'CLAUDE.md'), 'old')
  await runGit(['add', '-A'], seed)
  await runGit(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'v1'], seed)
  await runGit(['push', '-q', 'origin', 'HEAD'], seed)

  const first = await connect({ repoDir: devA, remoteUrl: remote, deviceId: 'pc' })
  assert.equal(first.ok, false)
  assert.equal(first.legacy, true)
  assert.ok(existsSync(join(devA, 'shared', 'CLAUDE.md')), '未確認前不得清除內容')

  const second = await connect({ repoDir: devA, remoteUrl: remote, deviceId: 'pc', reinitLegacy: true })
  assert.ok(second.ok, second.error)
  assert.equal(readManifest(devA).schemaVersion, 2)
  assert.equal(existsSync(join(devA, 'shared')), false)
})

// 兩台裝置幾乎同時修改 manifest 時，後推的一方 push 會被拒；
// 必須重新對齊遠端後重算，兩邊的變更都要保留，而不是互相覆蓋或卡住。
test('push 被拒時重新對齊並重算，兩台裝置的變更都保留', async () => {
  await connect({ repoDir: devA, remoteUrl: remote, deviceId: 'A' })
  await connect({ repoDir: devB, remoteUrl: remote, deviceId: 'B' })

  let calls = 0
  const r = await commitMutation(devA, async () => {
    calls++
    if (calls === 1) {
      // A 已對齊、尚未 push 時，B 搶先推送一個 profile
      const rb = await mutateManifest(devB, (m) => ({ ...addProfile(m, '家裡'), message: 'B' }))
      assert.ok(rb.ok, rb.error)
    }
    const m = readManifest(devA)
    addProfile(m, '工作')
    writeFileSync(join(devA, 'cim-sync.json'), JSON.stringify(m, null, 2) + '\n')
    return { ok: true, message: 'A' }
  })
  assert.ok(r.ok, r.error)
  assert.equal(calls, 2, '第一次 push 應被拒並重試一次')

  await runGit(['fetch', '-q', 'origin'], devB)
  const sync = await mutateManifest(devB, () => ({ ok: true }))
  assert.ok(sync.ok)
  const labels = readManifest(devB).profiles.map((p) => p.label)
  assert.deepEqual(labels.sort(), ['家裡', '工作', '通用'].sort())
})

// 本機 clone 若殘留未推送的 commit（例如上次 push 失敗），下次操作必須以遠端為準
test('本機殘留的未推送 commit 會在下次操作時被丟棄', async () => {
  await connect({ repoDir: devA, remoteUrl: remote, deviceId: 'A' })
  writeFileSync(join(devA, 'junk.txt'), 'x')
  await runGit(['add', '-A'], devA)
  await runGit(['commit', '-q', '-m', 'local only'], devA)

  const r = await mutateManifest(devA, (m) => ({ ...registerDevice(m, 'C'), message: 'C' }))
  assert.ok(r.ok, r.error)
  assert.equal(existsSync(join(devA, 'junk.txt')), false)
})

// 刪除 profile 的前提：repo 中沒有任何屬於它的設定；空的 settings.json 不算內容
test('profileIsEmpty 只把「不存在」或「只有空 settings.json」視為空', () => {
  const dir = join(root, 'r')
  mkdirSync(join(dir, 'profiles', 'p1'), { recursive: true })
  assert.equal(profileIsEmpty(dir, 'nope'), true)
  writeFileSync(join(dir, 'profiles', 'p1', 'settings.json'), '{}')
  assert.equal(profileIsEmpty(dir, 'p1'), true)
  writeFileSync(join(dir, 'profiles', 'p1', 'settings.json'), '{"theme":"dark"}')
  assert.equal(profileIsEmpty(dir, 'p1'), false)
  writeFileSync(join(dir, 'profiles', 'p1', 'settings.json'), '{}')
  mkdirSync(join(dir, 'profiles', 'p1', 'skills'))
  assert.equal(profileIsEmpty(dir, 'p1'), false)
})

// 舊格式 manifest 沒有 profiles 欄位；未重新初始化前任何 manifest 操作都必須拒絕，避免寫出半新半舊的資料
test('v1 格式的 repo 上拒絕 manifest 操作', async () => {
  const seed = join(root, 'seed')
  await runGit(['clone', '-q', remote, seed], root)
  writeFileSync(join(seed, 'cim-sync.json'), JSON.stringify({ schemaVersion: 1, devices: [], items: {} }))
  await runGit(['add', '-A'], seed)
  await runGit(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'v1'], seed)
  await runGit(['push', '-q', 'origin', 'HEAD'], seed)
  await runGit(['clone', '-q', remote, devA], root)

  const r = await mutateManifest(devA, (m) => ({ ...addProfile(m, '工作'), message: 'x' }))
  assert.equal(r.ok, false)
  assert.equal(readManifest(devA).schemaVersion, 1)
})
