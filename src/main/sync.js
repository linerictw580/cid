import { app } from 'electron'
import { readdirSync, statSync, existsSync, rmSync } from 'fs'
import { homedir, hostname } from 'os'
import { join } from 'path'
import { probeGit } from './sync/git'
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

// v1 同步白名單：只有列在這裡的項目會被納入跨裝置同步。
// 採「白名單」而非「黑名單」——未列出者一律不碰，避免誤同步機密或執行期產物。
// merge: 'json' 表示該檔以鍵級 deep-merge 合併（shared base + 裝置 overlay），其餘為整檔/整目錄。
// 註：hook 的「定義」是 settings.json 內的 hooks 鍵，已隨 settings.json 同步；
// 這裡的 hooks/ 目錄涵蓋的是 hook 定義所呼叫的「腳本檔」（如 notify.ps1），
// 否則會同步了 hook 設定卻漏掉它要執行的腳本。
export const ALLOWLIST = [
  { key: 'CLAUDE.md', type: 'file', label: '全域指令 (CLAUDE.md)' },
  { key: 'settings.json', type: 'file', label: '設定 (settings.json)', merge: 'json' },
  { key: 'keybindings.json', type: 'file', label: '快捷鍵 (keybindings.json)' },
  { key: 'skills', type: 'dir', label: '技能 (skills/)' },
  { key: 'agents', type: 'dir', label: '子代理 (agents/)' },
  { key: 'commands', type: 'dir', label: '自訂指令 (commands/)' },
  { key: 'output-styles', type: 'dir', label: '輸出樣式 (output-styles/)' },
  { key: 'rules', type: 'dir', label: '規則 (rules/)' },
  { key: 'hooks', type: 'dir', label: 'Hooks 腳本 (hooks/)' }
]

// 永不同步（含機密 / 機器特定 / 執行期狀態）。白名單機制下掃描本就不會納入這些，
// 此清單供文件與後續階段的防呆檢查參照。
// 註：~/.claude.json（含 OAuth token / trust / 使用者層級 MCP）位於 .claude 之外，
// 掃描不會觸及；MCP 同步留待 v2 再處理。
export const NEVER_SYNC = [
  '.credentials.json', // OAuth token
  'settings.local.json', // 個人本機覆寫
  'CLAUDE.local.md', // 個人本機指令
  'projects', // session 對話歷史
  'history',
  'history.jsonl',
  'todos',
  'shell-snapshots',
  'statsig'
]

// 掃描本機 ~/.claude，回報白名單各項目是否存在（唯讀，不寫入任何檔案）。
// 回傳 { claudeDir, items: [{ key, label, type, exists, childCount }] }。
// childCount 僅對存在的目錄計算（略過隱藏檔），供 UI 顯示「N 項」；檔案或不存在時為 null。
export function scanLocal() {
  const dir = claudeDir()
  const items = ALLOWLIST.map((entry) => {
    const full = join(dir, entry.key)
    let exists = false
    let childCount = null
    try {
      const st = statSync(full)
      exists = true
      if (st.isDirectory()) {
        try {
          childCount = readdirSync(full).filter((n) => !n.startsWith('.')).length
        } catch {
          childCount = null
        }
      }
    } catch {
      exists = false
    }
    return { key: entry.key, label: entry.label, type: entry.type, exists, childCount }
  })
  return { claudeDir: dir, items }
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
// 回傳 { git, connected, legacy, remoteUrl, deviceId, hostname, profiles, devices, subscribed, refreshError }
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
