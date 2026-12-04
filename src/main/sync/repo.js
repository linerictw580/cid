import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join, dirname } from 'path'
import { runGit, probeGit, isPushRejected } from './git.js'
import {
  SCHEMA_VERSION,
  defaultManifest,
  readManifest,
  writeManifest,
  registerDevice,
  validateDeviceId
} from './manifest.js'

// 同步 repo 的本機 clone 管理（不依賴 electron；repoDir 由呼叫端注入）。
// 本機 clone 完全由 CIM 管理：每次操作前都 reset 對齊遠端，不保留未推送狀態、不做 git merge。

const MAX_ATTEMPTS = 3

// 設定 repo-local 的提交者身分（使用者無全域 git identity 時 commit 不會失敗），
// 並關閉換行轉換，確保寫入與讀回的 bytes 一致（hash 比對才穩定）
async function ensureRepoConfig(dir) {
  const name = await runGit(['config', 'user.name'], dir)
  if (!name.ok || !name.stdout) await runGit(['config', 'user.name', 'CIM'], dir)
  const email = await runGit(['config', 'user.email'], dir)
  if (!email.ok || !email.stdout) await runGit(['config', 'user.email', 'cim@localhost'], dir)
  await runGit(['config', 'core.autocrlf', 'false'], dir)
}

// 對齊遠端：fetch 後把本機分支重設為 origin/<branch>，清掉所有未追蹤檔。
// 遠端仍是空 repo 時，把本機也重設為「無 commit、無檔案」的狀態。
// 回傳 { ok, error?, branch, empty }
export async function alignRemote(dir) {
  const f = await runGit(['fetch', '--prune', 'origin'], dir)
  if (!f.ok) return { ok: false, error: `git fetch 失敗：${f.stderr}` }

  const sym = await runGit(['symbolic-ref', '--short', 'HEAD'], dir)
  const branch = sym.ok && sym.stdout ? sym.stdout : 'main'

  const remoteRef = await runGit(['rev-parse', '--verify', '-q', `refs/remotes/origin/${branch}`], dir)
  if (remoteRef.ok) {
    const r = await runGit(['reset', '--hard', `origin/${branch}`], dir)
    if (!r.ok) return { ok: false, error: `git reset 失敗：${r.stderr}` }
    await runGit(['clean', '-fdx'], dir)
    return { ok: true, branch, empty: false }
  }

  // 遠端空 repo：丟棄本機可能殘留的未推送 commit 與檔案
  await runGit(['update-ref', '-d', `refs/heads/${branch}`], dir)
  await runGit(['read-tree', '--empty'], dir)
  await runGit(['clean', '-fdx'], dir)
  return { ok: true, branch, empty: true }
}

// 在對齊遠端的乾淨狀態上執行 mutate()，有變更就 commit + push。
// push 因遠端有新 commit 被拒時，重新對齊再執行一次 mutate（最多 MAX_ATTEMPTS 次），
// 因此 mutate 必須依「當下 repo 狀態」計算，不可依賴外部快取。
// mutate(ctx) 回傳 { ok, error?, message?, ... }；ok 為 false 時中止且不 commit。
// 回傳 mutate 的結果加上 { noChange }
export async function commitMutation(dir, mutate) {
  let lastError = ''
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const align = await alignRemote(dir)
    if (!align.ok) return { ok: false, error: align.error }

    const result = await mutate({ branch: align.branch, empty: align.empty })
    if (!result || !result.ok) return result || { ok: false, error: '操作失敗。' }

    await runGit(['add', '-A'], dir)
    const staged = await runGit(['diff', '--cached', '--name-only'], dir)
    if (!staged.stdout) return { ...result, noChange: true }

    const c = await runGit(['commit', '-m', result.message || 'chore: 更新同步設定'], dir)
    if (!c.ok) return { ok: false, error: `git commit 失敗：${c.stderr}` }

    const pushArgs = align.empty
      ? ['push', '-u', 'origin', align.branch]
      : ['push', 'origin', align.branch]
    const p = await runGit(pushArgs, dir)
    if (p.ok) return { ...result, noChange: false }
    if (!isPushRejected(p.stderr))
      return { ok: false, error: `git push 失敗（請確認對此 repo 有寫入權限）：${p.stderr}` }
    lastError = p.stderr
  }
  return { ok: false, error: `遠端持續有其他裝置的新變更，請稍後再試。${lastError}` }
}

function writeReadme(dir) {
  writeFileSync(
    join(dir, 'README.md'),
    [
      '# CIM 同步 repo',
      '',
      '此 repo 由 CIM（Claude Instance Manager）代管，用於跨裝置同步使用者層級的 Claude Code 設定（~/.claude）。',
      '',
      '- `cim-sync.json`：profile 清單、各裝置訂閱的 profile、不同步的項目。',
      '- `profiles/<id>/`：屬於該 profile 的設定；每台裝置套用它所訂閱的 profile（common 為所有裝置共用）。',
      '',
      '目錄結構與 cim-sync.json 由 CIM 維護，請避免手動修改。',
      ''
    ].join('\n'),
    'utf8'
  )
}

// 移除 repo 工作目錄內 .git 以外的所有內容（v1 重新初始化用）
function clearWorkingTree(dir) {
  for (const name of readdirSync(dir)) {
    if (name === '.git') continue
    rmSync(join(dir, name), { recursive: true, force: true })
  }
}

// 連線到私有 repo：clone（或更新既有 clone）、必要時初始化 v2 骨架、註冊本機裝置。
// 遇到 v1 格式 repo 時，reinitLegacy 為 false 則回傳 { ok:false, legacy:true } 讓 UI 先徵求確認。
// 回傳 { ok, error?, legacy? }
export async function connect({ repoDir, remoteUrl, deviceId, reinitLegacy = false }) {
  const url = (remoteUrl || '').trim()
  const id = (deviceId || '').trim()
  if (!url) return { ok: false, error: '請輸入私有 repo 的 URL。' }
  const idErr = validateDeviceId(id)
  if (idErr) return { ok: false, error: idErr }

  const probe = await probeGit()
  if (!probe.available) return { ok: false, error: '找不到系統 git，請先安裝 git 後再試。' }

  if (existsSync(join(repoDir, '.git'))) {
    await runGit(['remote', 'set-url', 'origin', url], repoDir)
  } else {
    rmSync(repoDir, { recursive: true, force: true })
    const c = await runGit(['clone', url, repoDir], dirname(repoDir))
    if (!c.ok) return { ok: false, error: `git clone 失敗：${c.stderr}` }
  }
  await ensureRepoConfig(repoDir)

  return commitMutation(repoDir, ({ empty }) => {
    let m = empty ? null : readManifest(repoDir)
    let message
    if (!m) {
      m = defaultManifest()
      message = 'chore: 初始化 CIM 同步 repo'
    } else if ((m.schemaVersion || 1) < SCHEMA_VERSION) {
      if (!reinitLegacy) {
        return {
          ok: false,
          legacy: true,
          error: '此 repo 為舊版同步格式，需要重新初始化。'
        }
      }
      clearWorkingTree(repoDir)
      m = defaultManifest()
      message = 'chore: 重新初始化為 CIM 同步格式 v2'
    } else if (m.schemaVersion > SCHEMA_VERSION) {
      return { ok: false, error: '此 repo 由較新版的 CIM 建立，請先更新 CIM。' }
    }

    const reg = registerDevice(m, id)
    if (!message) message = reg.added ? `chore: 註冊裝置 ${id}` : 'chore: 更新同步設定'
    writeManifest(repoDir, m)
    writeReadme(repoDir)
    return { ok: true, message }
  })
}

// 對已連線的 repo 套用一個 manifest 操作（op 就地修改 manifest 並回傳 { ok, error?, message }）
export function mutateManifest(repoDir, op) {
  return commitMutation(repoDir, () => {
    const m = readManifest(repoDir)
    if (!m) return { ok: false, error: '同步 repo 缺少 cim-sync.json，請重新連線。' }
    if (m.schemaVersion !== SCHEMA_VERSION)
      return { ok: false, error: '同步 repo 格式與此版 CIM 不符，請重新連線。' }
    const r = op(m)
    if (!r.ok) return r
    writeManifest(repoDir, m)
    return r
  })
}

// profile 在 repo 內是否沒有任何單元（目錄不存在、或只剩空的 settings.json）
export function profileIsEmpty(repoDir, profileId) {
  const dir = join(repoDir, 'profiles', profileId)
  if (!existsSync(dir)) return true
  for (const name of readdirSync(dir)) {
    if (name !== 'settings.json') return false
    let keys
    try {
      keys = Object.keys(JSON.parse(readFileSync(join(dir, name), 'utf8')) || {})
    } catch {
      return false // 無法解析：保守視為非空
    }
    if (keys.length > 0) return false
  }
  return true
}

export function removeClone(repoDir) {
  rmSync(repoDir, { recursive: true, force: true })
}
