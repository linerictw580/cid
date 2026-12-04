import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runGit } from '../src/main/sync/git.js'
import { connect, alignRemote, mutateManifest } from '../src/main/sync/repo.js'
import { readManifest, addProfile, setDeviceProfiles } from '../src/main/sync/manifest.js'
import { planSync } from '../src/main/sync/engine.js'
import { applySync } from '../src/main/sync/apply.js'
import { readState } from '../src/main/sync/state.js'
import { listManaged, moveUnit, setIgnored } from '../src/main/sync/manage.js'
import { looksSensitive } from '../src/main/sync/units.js'

let root, remote

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cim-manage-test-'))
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

function makeDevice(name) {
  const d = join(root, name)
  mkdirSync(join(d, 'claude'), { recursive: true })
  return {
    id: name,
    home: `C:\\Users\\${name}`,
    claudeDir: join(d, 'claude'),
    repoDir: join(d, 'sync-repo'),
    statePath: join(d, 'state.json'),
    backupDir: join(d, 'backup')
  }
}

async function preview(dev) {
  await alignRemote(dev.repoDir)
  const { items } = planSync({
    ...dev,
    deviceId: dev.id,
    manifest: readManifest(dev.repoDir),
    state: readState(dev.statePath)
  })
  return Object.fromEntries(items.map((i) => [i.path, i]))
}

const apply = (dev, decisions = {}) => applySync({ ...dev, deviceId: dev.id, decisions })

// 公司電腦（common + work）與家裡電腦（只有 common），都已同步一個 common 的 skill
async function setup() {
  const W = makeDevice('work')
  const H = makeDevice('home')
  await connect({ repoDir: W.repoDir, remoteUrl: remote, deviceId: W.id })
  await connect({ repoDir: H.repoDir, remoteUrl: remote, deviceId: H.id })
  let workId
  await mutateManifest(W.repoDir, (m) => {
    const r = addProfile(m, '工作')
    workId = r.profile.id
    setDeviceProfiles(m, W.id, [workId])
    return { ...r, message: 'work' }
  })
  write(join(W.claudeDir, 'skills', 'deploy', 'SKILL.md'), 'deploy')
  write(join(W.claudeDir, 'settings.json'), JSON.stringify({ theme: 'dark' }))
  const ok = await apply(W, {
    'skills/deploy': { action: 'new', choice: 'assign', profile: 'common' },
    'settings.json#theme': { action: 'new', choice: 'assign', profile: 'common' }
  })
  assert.ok(ok.ok, ok.error)
  assert.ok((await apply(H)).ok)
  assert.ok(existsSync(join(H.claudeDir, 'skills', 'deploy')))
  return { W, H, workId }
}

// 使用情境：發現某個 skill 其實只有工作用，把它從 common 移到 work
test('從 common 移到 work：公司電腦維持已同步，家裡電腦被詢問是否刪除', async () => {
  const { W, H, workId } = await setup()
  const r = await moveUnit(W.repoDir, 'skills/deploy', workId)
  assert.ok(r.ok, r.error)

  const managed = listManaged(W.repoDir)
  assert.deepEqual(managed.units.find((u) => u.path === 'skills/deploy').profiles, [workId])

  assert.equal((await preview(W))['skills/deploy'].action, 'none')
  const ph = await preview(H)
  assert.equal(ph['skills/deploy'].action, 'not-applicable')
  assert.equal(ph['skills/deploy'].modified, false)
})

test('settings 鍵也能搬移 profile，值不變', async () => {
  const { W, workId } = await setup()
  assert.ok((await moveUnit(W.repoDir, 'settings.json#theme', workId)).ok)
  const common = JSON.parse(readFileSync(join(W.repoDir, 'profiles', 'common', 'settings.json'), 'utf8'))
  const work = JSON.parse(readFileSync(join(W.repoDir, 'profiles', workId, 'settings.json'), 'utf8'))
  assert.equal(common.theme, undefined)
  assert.equal(work.theme, 'dark')
  assert.equal((await preview(W))['settings.json#theme'].action, 'none')
})

// 設為不同步只是「不再透過同步管理」，不能讓其他裝置把本機的那份刪掉
test('設為不同步：從 repo 移除，但各裝置本機檔案保留、也不再詢問', async () => {
  const { W, H } = await setup()
  assert.ok((await setIgnored(W.repoDir, 'skills/deploy', true)).ok)
  assert.equal(existsSync(join(W.repoDir, 'profiles', 'common', 'skills', 'deploy')), false)

  for (const dev of [W, H]) {
    const p = await preview(dev)
    assert.equal(p['skills/deploy'], undefined, `${dev.id} 不應再列出`)
    assert.ok((await apply(dev)).ok)
    assert.ok(existsSync(join(dev.claudeDir, 'skills', 'deploy')), `${dev.id} 本機檔案要保留`)
  }

  // 恢復同步後以新項目重新詢問歸屬
  assert.ok((await setIgnored(W.repoDir, 'skills/deploy', false)).ok)
  assert.equal((await preview(W))['skills/deploy'].action, 'new')
})

test('looksSensitive 只標記可能含機密的 settings 鍵', () => {
  assert.equal(looksSensitive('settings.json#env'), true)
  assert.equal(looksSensitive('settings.json#apiKeyHelper'), true)
  assert.equal(looksSensitive('settings.json#theme'), false)
  assert.equal(looksSensitive('settings.json#autoUpdatesChannel'), false)
  assert.equal(looksSensitive('skills/token-tools'), false, '檔案內容無法判斷，不標記')
})
