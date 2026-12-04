import { cpSync, existsSync, mkdirSync, rmSync } from 'fs'
import { join, dirname } from 'path'
import { commitMutation } from './repo.js'
import { readManifest, writeManifest, SCHEMA_VERSION } from './manifest.js'
import { scanRepoUnits, settingsKeyOf, readSettings, writeSettingsKeys, isExcluded, looksSensitive } from './units.js'

// 項目管理（docs/sync-design.md §5.4）：檢視 repo 內各單元的歸屬、改變 profile、設為 / 取消不同步。
// 這些操作只改 repo；各裝置下次同步時依三方比對自然得到正確結果。

// 列出 repo 內所有單元與 ignored 清單（repoDir 需已對齊遠端）
// 回傳 { units: [{ path, kind, profiles, sensitive }], ignored: [path] }
export function listManaged(repoDir) {
  const m = readManifest(repoDir)
  const units = [...scanRepoUnits(repoDir).entries()]
    .map(([path, u]) => ({ path, kind: u.kind, profiles: u.profiles, sensitive: looksSensitive(path) }))
    .sort((a, b) => a.path.localeCompare(b.path))
  return { units, ignored: (m && m.ignored) || [] }
}

function withManifest(repoDir, fn) {
  return commitMutation(repoDir, () => {
    const m = readManifest(repoDir)
    if (!m || m.schemaVersion !== SCHEMA_VERSION)
      return { ok: false, error: '同步 repo 格式與此版 CIM 不符，請重新連線。' }
    return fn(m)
  })
}

// 從 repo 的某個 profile 移除單元
function removeFromProfile(repoDir, profileId, path) {
  const key = settingsKeyOf(path)
  const base = join(repoDir, 'profiles', profileId)
  if (key !== null) {
    if (!existsSync(join(base, 'settings.json'))) return { ok: true }
    return writeSettingsKeys(base, { [key]: undefined })
  }
  rmSync(join(base, path), { recursive: true, force: true })
  return { ok: true }
}

// 把單元從目前的 profile 搬到 toProfile
export function moveUnit(repoDir, path, toProfile) {
  return withManifest(repoDir, (m) => {
    if (isExcluded(path)) return { ok: false, error: '此項目不允許同步。' }
    const target = m.profiles.find((p) => p.id === toProfile)
    if (!target) return { ok: false, error: '找不到目標 profile。' }
    const u = scanRepoUnits(repoDir).get(path)
    if (!u) return { ok: false, error: '此項目已不在 repo 中，請重新整理。' }
    if (u.profiles.length === 1 && u.profiles[0] === toProfile) return { ok: true, message: '' }

    // 以第一個 profile 的內容為準（重複出現時順便收斂成一份）
    const from = u.profiles[0]
    const key = settingsKeyOf(path)
    if (key !== null) {
      const value = readSettings(join(repoDir, 'profiles', from)).data[key]
      const dir = join(repoDir, 'profiles', toProfile)
      mkdirSync(dir, { recursive: true })
      const w = writeSettingsKeys(dir, { [key]: value })
      if (!w.ok) return { ok: false, error: w.error }
    } else {
      const dest = join(repoDir, 'profiles', toProfile, path)
      mkdirSync(dirname(dest), { recursive: true })
      rmSync(dest, { recursive: true, force: true })
      cpSync(join(repoDir, 'profiles', from, path), dest, { recursive: true })
    }
    for (const pid of u.profiles) {
      if (pid === toProfile) continue
      const r = removeFromProfile(repoDir, pid, path)
      if (!r.ok) return { ok: false, error: r.error }
    }
    return { ok: true, message: `sync: ${path} 移到 profile ${target.label}` }
  })
}

// 設為不同步：加入 ignored 並從 repo 移除（各裝置本機的檔案不受影響）；
// 取消不同步：移出 ignored，下次同步時會以新項目詢問歸屬
export function setIgnored(repoDir, path, ignored) {
  return withManifest(repoDir, (m) => {
    const set = new Set(m.ignored || [])
    if (ignored) {
      set.add(path)
      const u = scanRepoUnits(repoDir).get(path)
      for (const pid of (u && u.profiles) || []) {
        const r = removeFromProfile(repoDir, pid, path)
        if (!r.ok) return { ok: false, error: r.error }
      }
    } else {
      set.delete(path)
    }
    m.ignored = [...set].sort()
    writeManifest(repoDir, m)
    return { ok: true, message: `sync: ${path} ${ignored ? '設為不同步' : '恢復同步'}` }
  })
}
