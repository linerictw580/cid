import { effectiveProfiles } from './manifest.js'
import {
  scanUnits,
  scanRepoUnits,
  readSettings,
  localUnitHash,
  repoUnitHash,
  settingsKeyOf,
  isExcluded,
  looksSensitive
} from './units.js'
import { join } from 'path'

// 雙向同步的三方比對（只計算，不寫入）。判定規則見 docs/sync-design.md §5.2。
//
// 每個單元取：
//   L：本機內容 hash（不存在為 null）
//   R：repo 中所屬 profile 的內容 hash
//   B：上次同步成功時的 hash（state，不存在為 null）
//
// 產出的 action：
//   自動：'none'（已同步）/ 'push' / 'pull'
//   需決定（附 options）：'conflict' / 'remote-deleted' / 'local-deleted' / 'not-applicable' / 'new'
//   僅提示：'name-taken' / 'duplicate' / 'error'
//
// options（供決策 UI 使用）：
//   'keep-local'    以本機為準推送到 repo
//   'keep-remote'   以 repo 為準拉到本機
//   'delete-local'  刪除本機（先備份）
//   'delete-remote' 從 repo 刪除
//   'untrack'       保留本機檔案，但不再由同步管理
//   'assign'        指派到某個 profile（新項目）
//   'ignore'        標為不同步（新項目）

export const AUTO_ACTIONS = ['none', 'push', 'pull']
export const DECISION_ACTIONS = ['conflict', 'remote-deleted', 'local-deleted', 'not-applicable', 'new']

function labelOf(path) {
  const key = settingsKeyOf(path)
  if (key !== null) return key
  const segs = path.split('/')
  return segs[segs.length - 1]
}

function groupOf(path) {
  if (settingsKeyOf(path) !== null) return 'settings.json'
  return path.includes('/') ? path.split('/')[0] : null
}

// 單一單元的判定（純函式，供測試直接驗證判定表）。
// ctx: { L, R, B, repoProfiles: [id], subscribed: Set<id>, ignored: bool, prevProfile }
export function classify({ L, R, B, repoProfiles = [], subscribed, ignored = false, prevProfile = null }) {
  if (ignored) return { action: 'skip' }
  if (repoProfiles.length > 1) return { action: 'duplicate' }

  const P = repoProfiles[0] || null

  // 不在 repo
  if (!P) {
    if (!B) return L ? { action: 'new', options: ['assign', 'ignore'] } : { action: 'skip' }
    if (!L) return { action: 'none' } // 兩邊都已刪除
    if (L === B) {
      return { action: 'remote-deleted', options: ['delete-local', 'keep-local'], profile: prevProfile }
    }
    return { action: 'conflict', options: ['keep-local', 'delete-local'], profile: prevProfile }
  }

  // 在 repo，但屬於本機未訂閱的 profile
  if (!subscribed.has(P)) {
    if (!B) return L ? { action: 'name-taken', profile: P } : { action: 'skip' }
    if (!L) return { action: 'none' }
    return {
      action: 'not-applicable',
      options: ['delete-local', 'untrack'],
      modified: L !== B,
      profile: P
    }
  }

  // 在 repo，且屬於本機訂閱的 profile
  return { ...classifySubscribed({ L, B, R }), profile: P }
}

function classifySubscribed({ L, B, R }) {
  if (L === R) return { action: 'none' }
  if (!B) return L ? { action: 'conflict', options: ['keep-local', 'keep-remote'] } : { action: 'pull' }
  if (L === B) return { action: 'pull' }
  if (R === B) {
    return L
      ? { action: 'push' }
      : { action: 'local-deleted', options: ['delete-remote', 'keep-remote'] }
  }
  // 兩邊都改了（含本機刪除、repo 修改）
  return L
    ? { action: 'conflict', options: ['keep-local', 'keep-remote'] }
    : { action: 'conflict', options: ['keep-remote', 'delete-remote'] }
}

// 計算整個同步計畫。repoDir 需已對齊遠端。
// 回傳 { settingsError, items: [{ path, kind, label, group, action, options?, profile, modified?, L, R, B }] }
// action 為 'skip' 的單元不列出。
export function planSync({ claudeDir, repoDir, home, deviceId, manifest, state }) {
  const local = scanUnits(claudeDir)
  const settingsError = local.settingsError
  const localSettings = settingsError ? null : readSettings(claudeDir).data
  const repoUnits = scanRepoUnits(repoDir)
  const subscribed = new Set(effectiveProfiles(manifest, deviceId))
  const ignored = new Set(manifest.ignored || [])
  const base = (state && state.units) || {}

  const localByPath = new Map(local.units.map((u) => [u.path, u]))
  const paths = new Set([...localByPath.keys(), ...repoUnits.keys(), ...Object.keys(base)])

  const repoSettingsCache = {}
  const repoSettingsOf = (pid) => {
    if (!(pid in repoSettingsCache)) {
      repoSettingsCache[pid] = readSettings(join(repoDir, 'profiles', pid)).data || {}
    }
    return repoSettingsCache[pid]
  }

  const items = []
  for (const path of [...paths].sort()) {
    if (isExcluded(path)) continue
    const lu = localByPath.get(path)
    const ru = repoUnits.get(path)
    const kind = (lu && lu.kind) || (ru && ru.kind) || (settingsKeyOf(path) !== null ? 'key' : 'file')
    const isKey = settingsKeyOf(path) !== null
    const b = base[path] || null
    const info = { path, kind, label: labelOf(path), group: groupOf(path), sensitive: looksSensitive(path) }

    // settings.json 讀不到時，不能把「讀不到」當成「鍵被刪除」
    if (isKey && settingsError) {
      items.push({ ...info, action: 'error', error: settingsError })
      continue
    }

    const L = isKey
      ? localUnitHash(claudeDir, path, { settings: localSettings, home })
      : localUnitHash(claudeDir, path, { home })
    const repoProfiles = ru ? ru.profiles : []
    const R =
      repoProfiles.length === 1
        ? repoUnitHash(repoDir, repoProfiles[0], path, {
            repoSettings: isKey ? repoSettingsOf(repoProfiles[0]) : undefined
          })
        : null
    const B = b ? b.hash : null

    const c = classify({
      L,
      B,
      R,
      repoProfiles,
      subscribed,
      ignored: ignored.has(path),
      prevProfile: b ? b.profile : null
    })
    if (c.action === 'skip') continue
    items.push({
      ...info,
      ...c,
      profile: c.profile !== undefined ? c.profile : null,
      profiles: c.action === 'duplicate' ? repoProfiles : undefined,
      L,
      R,
      B
    })
  }

  return { settingsError, items }
}

// 計畫摘要（供 UI 顯示數量）
export function summarize(items) {
  const count = (a) => items.filter((i) => i.action === a).length
  return {
    push: count('push'),
    pull: count('pull'),
    inSync: count('none'),
    decisions: items.filter((i) => DECISION_ACTIONS.includes(i.action)).length,
    notices: items.filter((i) => ['name-taken', 'duplicate', 'error'].includes(i.action)).length
  }
}
