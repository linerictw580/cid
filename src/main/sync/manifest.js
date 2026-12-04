import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

// 同步 repo 的 manifest（cim-sync.json）讀寫與純邏輯操作。不依賴 electron。
// 格式見 docs/sync-design.md §3.1。

export const MANIFEST_FILE = 'cim-sync.json'
export const SCHEMA_VERSION = 2
export const COMMON_ID = 'common'

const NAME_RE = /^[A-Za-z0-9._-]+$/
const LABEL_MAX = 30

export function defaultManifest() {
  return {
    schemaVersion: SCHEMA_VERSION,
    profiles: [{ id: COMMON_ID, label: '通用', builtin: true }],
    devices: [],
    ignored: []
  }
}

// 讀取 manifest；不存在或無法解析回傳 null
export function readManifest(repoDir) {
  try {
    return JSON.parse(readFileSync(join(repoDir, MANIFEST_FILE), 'utf8'))
  } catch {
    return null
  }
}

export function writeManifest(repoDir, m) {
  writeFileSync(join(repoDir, MANIFEST_FILE), JSON.stringify(m, null, 2) + '\n', 'utf8')
}

export function validateDeviceId(id) {
  if (!id) return '請輸入本機裝置名稱。'
  if (!NAME_RE.test(id)) return '裝置名稱僅能包含英數字、底線、點與連字號。'
  return null
}

function cleanLabel(m, label, exceptId) {
  const l = (label || '').trim()
  if (!l) return { error: '請輸入 profile 名稱。' }
  if (l.length > LABEL_MAX) return { error: `profile 名稱最多 ${LABEL_MAX} 個字。` }
  const dup = m.profiles.some((p) => p.id !== exceptId && p.label.toLowerCase() === l.toLowerCase())
  if (dup) return { error: `已有名為「${l}」的 profile。` }
  return { label: l }
}

// profile id：建立時產生、之後不變，作為 repo 目錄名（改名只改 label）
function newProfileId(m) {
  const taken = new Set(m.profiles.map((p) => p.id))
  let id
  do {
    id = 'p-' + Math.random().toString(36).slice(2, 8)
  } while (taken.has(id))
  return id
}

// 以下操作皆就地修改 m，回傳 { ok, error? }

export function addProfile(m, label) {
  const c = cleanLabel(m, label)
  if (c.error) return { ok: false, error: c.error }
  const profile = { id: newProfileId(m), label: c.label }
  m.profiles.push(profile)
  return { ok: true, profile }
}

export function renameProfile(m, id, label) {
  const p = m.profiles.find((x) => x.id === id)
  if (!p) return { ok: false, error: '找不到此 profile。' }
  if (p.builtin) return { ok: false, error: '內建 profile 無法改名。' }
  const c = cleanLabel(m, label, id)
  if (c.error) return { ok: false, error: c.error }
  p.label = c.label
  return { ok: true }
}

// 刪除 profile。是否為空（repo 內無任何單元）由呼叫端檢查後以 isEmpty 傳入
export function deleteProfile(m, id, isEmpty) {
  const p = m.profiles.find((x) => x.id === id)
  if (!p) return { ok: false, error: '找不到此 profile。' }
  if (p.builtin) return { ok: false, error: '內建 profile 無法刪除。' }
  if (!isEmpty)
    return { ok: false, error: `「${p.label}」內還有項目，請先移到其他 profile 或設為不同步。` }
  m.profiles = m.profiles.filter((x) => x.id !== id)
  for (const d of m.devices) d.profiles = (d.profiles || []).filter((x) => x !== id)
  return { ok: true }
}

export function registerDevice(m, id) {
  if (m.devices.some((d) => d.id === id)) return { ok: true, added: false }
  m.devices.push({ id, label: id, profiles: [] })
  return { ok: true, added: true }
}

// 設定裝置訂閱的自訂 profile（common 隱含訂閱，不列入；未知 id 忽略）
export function setDeviceProfiles(m, deviceId, profileIds) {
  const d = m.devices.find((x) => x.id === deviceId)
  if (!d) return { ok: false, error: '此裝置尚未註冊。' }
  const valid = new Set(m.profiles.filter((p) => !p.builtin).map((p) => p.id))
  d.profiles = Array.from(new Set(profileIds || [])).filter((id) => valid.has(id))
  return { ok: true }
}

// 裝置生效的 profile id（common + 訂閱的自訂 profile）
export function effectiveProfiles(m, deviceId) {
  const d = m.devices.find((x) => x.id === deviceId)
  return [COMMON_ID, ...((d && d.profiles) || [])]
}
