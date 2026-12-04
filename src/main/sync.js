import { app } from 'electron'
import { existsSync, rmSync } from 'fs'
import { homedir, hostname } from 'os'
import { join } from 'path'
import { probeGit } from './sync/git'
import { scanUnits, SETTINGS_GROUP, DIR_GROUPS } from './sync/units'
import { planSync, summarize } from './sync/engine'
import { readState } from './sync/state'
import { applySync } from './sync/apply'
import { listManaged, moveUnit, setIgnored } from './sync/manage'
import {
  readManifest,
  addProfile as addProfileTo,
  renameProfile as renameProfileIn,
  deleteProfile as deleteProfileFrom,
  setDeviceProfiles,
  COMMON_ID,
  SCHEMA_VERSION
} from './sync/manifest'
import {
  connect as connectRepo,
  alignRemote,
  mutateManifest,
  profileIsEmpty,
  removeClone
} from './sync/repo'

// 同步功能的 Electron 轉接層：提供 userData / home 路徑給 src/main/sync/ 的純邏輯模組，
// 並作為 IPC handler 的進入點。設計見 docs/sync-design.md。

// ===== 使用者層級 Claude 設定（~/.claude） =====

// 使用者層級 Claude 設定目錄（~/.claude）
export function claudeDir() {
  return join(homedir(), '.claude')
}

// 掃描本機 ~/.claude 的同步單元（唯讀），依白名單分組供 UI 顯示。
// 回傳 { claudeDir, groups: [{ key, label, units: [{ path, kind, label }] }], settingsError }
export function scanLocal() {
  const dir = claudeDir()
  const { units, settingsError } = scanUnits(dir)
  const groups = [
    { key: '', label: '檔案', units: units.filter((u) => u.group === null) },
    { ...SETTINGS_GROUP, units: units.filter((u) => u.group === SETTINGS_GROUP.key) },
    ...DIR_GROUPS.map((g) => ({ ...g, units: units.filter((u) => u.group === g.key) }))
  ].filter((g) => g.units.length > 0)
  return { claudeDir: dir, groups, settingsError }
}

// ===== 同步 repo 連線與 profile 管理 =====

// 本機用來存放同步 repo 的目錄（CIM 代管於 userData 下，使用者不需手動管理）
export function repoDir() {
  return join(app.getPath('userData'), 'sync-repo')
}

// 移除 v1 遺留的本機狀態（v1 拉取用的 managed 清單，v2 已不使用）
export function cleanupLegacyState() {
  rmSync(join(app.getPath('userData'), 'sync-managed.json'), { force: true })
}

// 目前同步狀態（供 UI 顯示）。cfg 由呼叫端傳入 store.get('sync')。
// refresh 為 true 時先對齊遠端（取得其他裝置新增的 profile / 裝置），否則只讀本機 clone。
// 回傳 { git, connected, legacy, remoteUrl, deviceId, hostname, profiles, devices, subscribed, lastSyncAt, refreshError }
export async function getStatus(cfg = {}, { refresh = false } = {}) {
  const git = await probeGit()
  const dir = repoDir()
  const hasClone = !!(cfg.remoteUrl && cfg.deviceId && existsSync(join(dir, '.git')))
  let refreshError = null
  if (hasClone && refresh && git.available) {
    const a = await alignRemote(dir)
    if (!a.ok) refreshError = a.error
  }
  const raw = hasClone ? readManifest(dir) : null
  // 舊格式（v1）repo：視為未連線，讓使用者以原本的 URL / 裝置名稱重新連線並確認重新初始化
  const legacy = !!raw && raw.schemaVersion !== SCHEMA_VERSION
  const m = legacy ? null : raw
  const connected = hasClone && !legacy
  const me = m && m.devices.find((d) => d.id === cfg.deviceId)
  return {
    git,
    connected,
    legacy,
    remoteUrl: cfg.remoteUrl || '',
    deviceId: cfg.deviceId || '',
    hostname: hostname().replace(/[^A-Za-z0-9._-]/g, '-'),
    profiles: (m && m.profiles) || [],
    devices: (m && m.devices) || [],
    subscribed: [COMMON_ID, ...((me && me.profiles) || [])],
    lastSyncAt: cfg.lastSyncAt || null,
    refreshError
  }
}

// 連線到私有 repo（payload: { remoteUrl, deviceId, reinitLegacy }）
export function connect(payload = {}) {
  return connectRepo({ ...payload, repoDir: repoDir() })
}

// 解除連線：移除本機 repo 快取（不影響遠端 repo 與 ~/.claude）。
// store 端的 remoteUrl/deviceId 由 ipc 呼叫端清除。
export function disconnect() {
  removeClone(repoDir())
  return { ok: true }
}

export function addProfile(cfg, label) {
  return mutateManifest(repoDir(), (m) => {
    const r = addProfileTo(m, label)
    return r.ok ? { ...r, message: `chore: 新增 profile ${r.profile.label}` } : r
  })
}

export function renameProfile(cfg, id, label) {
  return mutateManifest(repoDir(), (m) => {
    const r = renameProfileIn(m, id, label)
    return r.ok ? { ...r, message: `chore: profile 改名為 ${(label || '').trim()}` } : r
  })
}

export function deleteProfile(cfg, id) {
  const dir = repoDir()
  return mutateManifest(dir, (m) => {
    const label = (m.profiles.find((p) => p.id === id) || {}).label || id
    const r = deleteProfileFrom(m, id, profileIsEmpty(dir, id))
    if (!r.ok) return r
    rmSync(join(dir, 'profiles', id), { recursive: true, force: true }) // 可能殘留空的 settings.json
    return { ...r, message: `chore: 刪除 profile ${label}` }
  })
}

// 設定本機裝置訂閱的自訂 profile
export function setSubscriptions(cfg, profileIds) {
  const id = cfg.deviceId
  return mutateManifest(repoDir(), (m) => {
    const r = setDeviceProfiles(m, id, profileIds)
    return r.ok ? { ...r, message: `chore: 更新 ${id} 訂閱的 profile` } : r
  })
}

// ===== 雙向同步 =====

// 本機同步狀態（上次同步成功時各單元的 hash），不進 repo
function statePath() {
  return join(app.getPath('userData'), 'sync-state.json')
}

// 預覽同步：對齊遠端後計算三方比對結果（不寫入 ~/.claude 與 repo）。
// 回傳 { ok, error?, items, summary, settingsError }
export async function previewSync(cfg = {}) {
  const dir = repoDir()
  if (!cfg.deviceId || !existsSync(join(dir, '.git')))
    return { ok: false, error: '尚未連線到同步 repo。' }
  const a = await alignRemote(dir)
  if (!a.ok) return { ok: false, error: a.error }
  const manifest = readManifest(dir)
  if (!manifest || manifest.schemaVersion !== SCHEMA_VERSION)
    return { ok: false, error: '同步 repo 格式與此版 CIM 不符，請重新連線。' }

  const { items, settingsError } = planSync({
    claudeDir: claudeDir(),
    repoDir: dir,
    home: homedir(),
    deviceId: cfg.deviceId,
    manifest,
    state: readState(statePath())
  })
  return { ok: true, items, summary: summarize(items), settingsError }
}

function timestamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

// 套用同步：重新對齊、重新計算後執行自動動作與 decisions（{ [unitPath]: { action, choice, profile? } }）。
// 覆寫 / 刪除本機檔案前備份到 userData/sync-backups/<時間戳>。
// 回傳 { ok, error?, replan?, counts, pending, backupDir, noChange }
export async function runSync(cfg = {}, decisions = {}) {
  const dir = repoDir()
  if (!cfg.deviceId || !existsSync(join(dir, '.git')))
    return { ok: false, error: '尚未連線到同步 repo。' }
  return applySync({
    claudeDir: claudeDir(),
    repoDir: dir,
    home: homedir(),
    deviceId: cfg.deviceId,
    statePath: statePath(),
    backupDir: join(app.getPath('userData'), 'sync-backups', timestamp()),
    decisions
  })
}

// ===== 項目管理 =====

// 列出 repo 內所有項目與不同步清單（先對齊遠端）→ { ok, error?, units, ignored }
export async function listItems(cfg = {}) {
  const dir = repoDir()
  if (!cfg.deviceId || !existsSync(join(dir, '.git')))
    return { ok: false, error: '尚未連線到同步 repo。' }
  const a = await alignRemote(dir)
  if (!a.ok) return { ok: false, error: a.error }
  return { ok: true, ...listManaged(dir) }
}

export function moveItem(cfg, path, toProfile) {
  return moveUnit(repoDir(), path, toProfile)
}

export function setItemIgnored(cfg, path, ignored) {
  return setIgnored(repoDir(), path, ignored)
}
