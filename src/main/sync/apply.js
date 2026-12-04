import { cpSync, existsSync, mkdirSync, rmSync } from 'fs'
import { join, dirname, normalize, sep } from 'path'
import { planSync } from './engine.js'
import { commitMutation } from './repo.js'
import { readManifest, writeManifest, SCHEMA_VERSION } from './manifest.js'
import {
  isExcluded,
  settingsKeyOf,
  readSettings,
  writeSettingsKeys,
  toRepoForm,
  fromRepoForm,
  SETTINGS_FILE
} from './units.js'
import { readState, writeState } from './state.js'

// 套用同步（docs/sync-design.md §5.3）：在對齊遠端的 repo 上重新計算計畫，
// 依自動動作與使用者決策寫入 ~/.claude 與 repo，commit + push；成功後才更新同步狀態。
// push 被拒時由 commitMutation 重新對齊並重算；此流程冪等，中斷後下次可從實際狀態重新推導。

// ===== 檔案操作（含硬性防呆） =====

function assertSafe(unitPath) {
  const filePart = unitPath.split('#')[0]
  if (isExcluded(unitPath) || normalize(filePart).split(sep).includes('..')) {
    throw new Error(`拒絕寫入不允許同步的路徑：${unitPath}`)
  }
}

function copyPath(src, dest) {
  mkdirSync(dirname(dest), { recursive: true })
  rmSync(dest, { recursive: true, force: true })
  cpSync(src, dest, { recursive: true })
}

// 決策是否有效：必須針對同一種判定、且選項在允許清單內
function validDecision(item, d) {
  if (!d || d.action !== item.action) return false
  if (!(item.options || []).includes(d.choice)) return false
  return true
}

// 把計畫項目 + 決策化為具體操作：
// { op: 'push'|'pull'|'delete-local'|'delete-remote'|'untrack'|'ignore'|'none', profile }
function resolveOp(item, d, profileIds) {
  if (item.action === 'none') return { op: 'none', profile: item.profile }
  if (item.action === 'push') return { op: 'push', profile: item.profile }
  if (item.action === 'pull') return { op: 'pull', profile: item.profile }
  switch (d.choice) {
    case 'keep-local': {
      const profile = d.profile || item.profile
      return profileIds.has(profile) ? { op: 'push', profile } : null
    }
    case 'keep-remote':
      return { op: 'pull', profile: item.profile }
    case 'delete-local':
      return { op: 'delete-local' }
    case 'delete-remote':
      return { op: 'delete-remote', profile: item.profile }
    case 'untrack':
      return { op: 'untrack' }
    case 'assign':
      return profileIds.has(d.profile) ? { op: 'push', profile: d.profile } : null
    case 'ignore':
      return { op: 'ignore' }
    default:
      return null
  }
}

// ===== 主流程 =====

// opts: { claudeDir, repoDir, home, deviceId, statePath, backupDir, decisions }
// decisions: { [unitPath]: { action, choice, profile? } }，action 為使用者做決定時看到的判定
// 回傳 { ok, error?, replan?, counts, pending, backupDir, noChange }
export async function applySync(opts) {
  const { claudeDir, repoDir, home, deviceId, statePath, backupDir, decisions = {} } = opts
  let outcome = null

  const result = await commitMutation(repoDir, () => {
    const manifest = readManifest(repoDir)
    if (!manifest || manifest.schemaVersion !== SCHEMA_VERSION)
      return { ok: false, error: '同步 repo 格式與此版 CIM 不符，請重新連線。' }

    const state = readState(statePath)
    const { items } = planSync({ claudeDir, repoDir, home, deviceId, manifest, state })
    const profileIds = new Set(manifest.profiles.map((p) => p.id))

    // 使用者看到的判定與重新計算後不同（例如其他裝置剛推送）→ 不可沿用舊決策
    const stale = items.filter((i) => decisions[i.path] && !validDecision(i, decisions[i.path]))
    if (stale.length > 0) {
      return {
        ok: false,
        replan: true,
        error: '遠端有新的變更，部分項目的狀態已改變，請重新檢查後再決定。'
      }
    }

    const ops = []
    let pending = 0
    for (const item of items) {
      const isAuto = ['none', 'push', 'pull'].includes(item.action)
      const d = decisions[item.path]
      if (!isAuto && !d) {
        if (item.options) pending++
        continue
      }
      const op = resolveOp(item, d, profileIds)
      if (!op) return { ok: false, error: `「${item.path}」的決定無效（profile 不存在？）。` }
      ops.push({ item, ...op })
    }

    outcome = executeOps({ ops, claudeDir, repoDir, home, manifest, backupDir })
    if (outcome.error) return { ok: false, error: outcome.error }

    // 新的同步狀態：本輪處理過的單元依結果更新；未決定 / 提示類單元保留原基準
    const next = { units: {} }
    const handled = new Set(ops.map((o) => o.item.path))
    for (const item of items) {
      if (!handled.has(item.path) && state.units[item.path]) {
        next.units[item.path] = state.units[item.path]
      }
    }
    for (const o of ops) {
      const h =
        o.op === 'push' ? o.item.L : o.op === 'pull' ? o.item.R : o.op === 'none' ? o.item.L : null
      if (h) next.units[o.item.path] = { hash: h, profile: o.profile }
    }
    outcome.nextState = next
    outcome.pending = pending

    const c = outcome.counts
    return {
      ok: true,
      message: `sync: ${deviceId} 同步（推送 ${c.push}、刪除 ${c.deleteRemote}、不同步 ${c.ignore}）`
    }
  })

  if (!result.ok) return { ...result, backupDir: outcome && outcome.backedUp ? backupDir : null }

  writeState(statePath, outcome.nextState)
  return {
    ok: true,
    counts: outcome.counts,
    pending: outcome.pending,
    backupDir: outcome.backedUp ? backupDir : null,
    noChange: result.noChange
  }
}

// 依操作清單寫入本機與 repo（manifest 的 ignored 也在此更新）。
// settings 鍵先彙整，最後各自一次寫入，避免反覆讀寫 settings.json。
function executeOps({ ops, claudeDir, repoDir, home, manifest, backupDir }) {
  const counts = { push: 0, pull: 0, deleteLocal: 0, deleteRemote: 0, ignore: 0, untrack: 0 }
  let backedUp = false
  const backup = (rel) => {
    const src = join(claudeDir, rel)
    if (!existsSync(src)) return
    const dest = join(backupDir, rel)
    if (existsSync(dest)) return // 同一輪（含重試）只備份最早的版本
    copyPath(src, dest)
    backedUp = true
  }

  const localSettings = readSettings(claudeDir)
  const localKeyUpdates = {}
  const repoKeyUpdates = {} // profileId → { key: value|undefined }
  const repoKeys = (pid) => (repoKeyUpdates[pid] = repoKeyUpdates[pid] || {})
  const repoSettingsCache = {}
  const repoSettingsOf = (pid) => {
    if (!(pid in repoSettingsCache)) {
      repoSettingsCache[pid] = readSettings(join(repoDir, 'profiles', pid)).data || {}
    }
    return repoSettingsCache[pid]
  }

  try {
    for (const { item, op, profile } of ops) {
      const path = item.path
      if (op === 'none') continue
      assertSafe(path)
      const key = settingsKeyOf(path)
      const repoPath = profile ? join(repoDir, 'profiles', profile, path) : null

      if (op === 'push') {
        if (key !== null) {
          if (!localSettings.ok) throw new Error('本機 settings.json 無法解析。')
          repoKeys(profile)[key] = toRepoForm(localSettings.data[key], home)
        } else {
          copyPath(join(claudeDir, path), repoPath)
        }
        counts.push++
      } else if (op === 'pull') {
        if (key !== null) {
          localKeyUpdates[key] = fromRepoForm(repoSettingsOf(profile)[key], home)
        } else {
          backup(path)
          copyPath(repoPath, join(claudeDir, path))
        }
        counts.pull++
      } else if (op === 'delete-local') {
        if (key !== null) localKeyUpdates[key] = undefined
        else {
          backup(path)
          rmSync(join(claudeDir, path), { recursive: true, force: true })
        }
        counts.deleteLocal++
      } else if (op === 'delete-remote') {
        if (key !== null) repoKeys(profile)[key] = undefined
        else rmSync(repoPath, { recursive: true, force: true })
        counts.deleteRemote++
      } else if (op === 'ignore') {
        manifest.ignored = Array.from(new Set([...(manifest.ignored || []), path])).sort()
        counts.ignore++
      } else if (op === 'untrack') {
        counts.untrack++
      }
    }

    if (Object.keys(localKeyUpdates).length > 0) {
      backup(SETTINGS_FILE)
      const w = writeSettingsKeys(claudeDir, localKeyUpdates)
      if (!w.ok) throw new Error(w.error)
    }
    for (const [pid, updates] of Object.entries(repoKeyUpdates)) {
      const dir = join(repoDir, 'profiles', pid)
      mkdirSync(dir, { recursive: true })
      const w = writeSettingsKeys(dir, updates)
      if (!w.ok) throw new Error(`repo 內 ${pid}/settings.json：${w.error}`)
    }
    if (counts.ignore > 0) {
      writeManifest(repoDir, manifest)
    }
  } catch (e) {
    return { error: e.message, counts, backedUp }
  }

  return { counts, backedUp }
}
