import { createHash } from 'crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'

// 同步「單元」模型：白名單掃描、排除清單、內容 hash、settings 鍵級讀寫、路徑範本化。
// 不依賴 electron；所有目錄由呼叫端注入。規格見 docs/sync-design.md §4、§5.1、§6。

export const SETTINGS_FILE = 'settings.json'
const KEY_SEP = '#'

// 白名單：頂層整檔單元與「每個子項目為一個單元」的目錄。settings.json 另以頂層鍵為單元。
export const FILE_UNITS = [
  { key: 'CLAUDE.md', label: '全域指令 (CLAUDE.md)' },
  { key: 'keybindings.json', label: '快捷鍵 (keybindings.json)' }
]
export const DIR_GROUPS = [
  { key: 'skills', label: '技能 (skills/)' },
  { key: 'agents', label: '子代理 (agents/)' },
  { key: 'commands', label: '自訂指令 (commands/)' },
  { key: 'output-styles', label: '輸出樣式 (output-styles/)' },
  { key: 'rules', label: '規則 (rules/)' },
  // hook 的定義在 settings.json#hooks；這裡是 hook 定義所呼叫的腳本檔
  { key: 'hooks', label: 'Hooks 腳本 (hooks/)' },
  { key: 'themes', label: '主題 (themes/)' },
  { key: 'workflows', label: 'Workflows (workflows/)' }
]
export const SETTINGS_GROUP = { key: SETTINGS_FILE, label: '設定 (settings.json)' }

// 永不同步（機密 / 機器特定 / 執行期狀態）。白名單本就不含這些，這裡作為寫入前的硬性防呆。
export const NEVER_SYNC = [
  '.credentials.json',
  'settings.local.json',
  'CLAUDE.local.md',
  'projects',
  'history',
  'history.jsonl',
  'todos',
  'shell-snapshots',
  'statsig',
  'plugins'
]

// Claude 帳號層級同步的 skills（Claude Code 只下載不上傳，本機修改會被覆寫）
const EXCLUDED_PREFIXES = ['skills/synced']

// 單元路徑是否被排除（任何段以 . 開頭、屬於 NEVER_SYNC、或在排除前綴下）
export function isExcluded(unitPath) {
  const filePart = unitPath.split(KEY_SEP)[0]
  const segs = filePart.split('/')
  if (segs.some((s) => s.startsWith('.'))) return true
  if (NEVER_SYNC.includes(segs[0])) return true
  return EXCLUDED_PREFIXES.some((p) => filePart === p || filePart.startsWith(p + '/'))
}

export function settingsKeyUnit(key) {
  return `${SETTINGS_FILE}${KEY_SEP}${key}`
}

// settings 鍵單元 → 鍵名；非鍵單元回傳 null
export function settingsKeyOf(unitPath) {
  const prefix = SETTINGS_FILE + KEY_SEP
  return unitPath.startsWith(prefix) ? unitPath.slice(prefix.length) : null
}

// 可能含機密的 settings 鍵（env 常放 API key；*Helper 類會執行取得憑證的指令）。
// 只用於 UI 警告，由使用者自行判斷是否同步。
const SENSITIVE_KEY_RE = /env|key|token|secret|password|credential|auth/i

export function looksSensitive(unitPath) {
  const key = settingsKeyOf(unitPath)
  return key !== null && SENSITIVE_KEY_RE.test(key)
}

// ===== 掃描 =====

function readJson(p) {
  try {
    return { ok: true, data: JSON.parse(readFileSync(p, 'utf8')) }
  } catch (e) {
    return { ok: false, error: e.message }
  }
}

// 掃描一個「設定根目錄」（本機 ~/.claude 或 repo 的 profiles/<id>）中的所有單元。
// 回傳 { units: [{ path, kind, group, label }], settingsError }
// kind：'file' / 'dir' / 'key'
export function scanUnits(baseDir) {
  const units = []
  let settingsError = null

  for (const f of FILE_UNITS) {
    const p = join(baseDir, f.key)
    if (existsSync(p) && statSync(p).isFile()) {
      units.push({ path: f.key, kind: 'file', group: null, label: f.label })
    }
  }

  const sp = join(baseDir, SETTINGS_FILE)
  if (existsSync(sp)) {
    const r = readJson(sp)
    if (!r.ok || !r.data || typeof r.data !== 'object' || Array.isArray(r.data)) {
      settingsError = `settings.json 無法解析：${r.error || '不是 JSON 物件'}`
    } else {
      for (const key of Object.keys(r.data)) {
        units.push({ path: settingsKeyUnit(key), kind: 'key', group: SETTINGS_FILE, label: key })
      }
    }
  }

  for (const g of DIR_GROUPS) {
    const dir = join(baseDir, g.key)
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const path = `${g.key}/${e.name}`
      if (isExcluded(path)) continue
      if (!e.isDirectory() && !e.isFile()) continue
      units.push({ path, kind: e.isDirectory() ? 'dir' : 'file', group: g.key, label: e.name })
    }
  }

  return { units: units.filter((u) => !isExcluded(u.path)), settingsError }
}

// 掃描 repo 內所有 profile，回傳 Map<unitPath, { kind, profiles: [profileId] }>。
// 同一單元出現在多個 profile 屬於異常（手動修改 repo 或極端競態），由呼叫端處理。
export function scanRepoUnits(repoDir) {
  const result = new Map()
  const root = join(repoDir, 'profiles')
  let ids = []
  try {
    ids = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
  } catch {
    return result
  }
  for (const id of ids) {
    for (const u of scanUnits(join(root, id)).units) {
      const cur = result.get(u.path)
      if (cur) cur.profiles.push(id)
      else result.set(u.path, { kind: u.kind, profiles: [id] })
    }
  }
  return result
}

// ===== 路徑範本化（settings 鍵值） =====

export const HOME_TOKEN = '{{HOME}}'

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// 把字串中的本機 home 路徑換成 {{HOME}}（不分大小寫；\ 與 / 兩種寫法）。
// 只替換完整路徑段：home 為 C:\Users\Lin 時不會吃掉 C:\Users\Lineric 的前綴。
function templatizeString(s, home) {
  const back = home.replace(/\//g, '\\')
  const fwd = back.replace(/\\/g, '/')
  let out = s
  for (const form of [back, fwd]) {
    // 後面必須是路徑分隔、引號、空白或結尾，才算完整的 home 路徑（中文名稱也適用）
    const re = new RegExp(escapeRe(form) + '(?=$|[\\\\/"\'\\s])', 'gi')
    out = out.replace(re, HOME_TOKEN)
  }
  return out
}

// {{HOME}} 換回本機 home：後面接 / 時用正斜線寫法，否則用原生反斜線寫法
function materializeString(s, home) {
  const back = home.replace(/\//g, '\\')
  const fwd = back.replace(/\\/g, '/')
  return s.split(HOME_TOKEN).reduce((acc, part) => acc + (part.startsWith('/') ? fwd : back) + part)
}

function mapStrings(v, fn) {
  if (typeof v === 'string') return fn(v)
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, fn))
  if (v && typeof v === 'object') {
    const out = {}
    for (const k of Object.keys(v)) out[k] = mapStrings(v[k], fn)
    return out
  }
  return v
}

// 本機值 → repo 形式
export function toRepoForm(value, home) {
  return mapStrings(value, (s) => templatizeString(s, home))
}

// repo 形式 → 本機值
export function fromRepoForm(value, home) {
  return mapStrings(value, (s) => materializeString(s, home))
}

// ===== hash =====

// 物件鍵排序後序列化，讓語意相同的 JSON 得到相同 hash
export function stableStringify(v) {
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']'
  if (v && typeof v === 'object') {
    return (
      '{' +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + stableStringify(v[k]))
        .join(',') +
      '}'
    )
  }
  return JSON.stringify(v)
}

function sha(...parts) {
  const h = createHash('sha256')
  for (const p of parts) h.update(p)
  return 'sha256:' + h.digest('hex')
}

// 檔案 / 目錄內容 hash；不存在回傳 null。
// 目錄：依排序後的相對路徑（/ 分隔）逐一納入「路徑 + 內容」，與檔案系統列舉順序無關。
export function hashPath(p) {
  if (!existsSync(p)) return null
  const st = statSync(p)
  if (st.isFile()) return sha('f\0', readFileSync(p))
  const entries = []
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name)
      const r = rel ? `${rel}/${name}` : name
      if (statSync(full).isDirectory()) walk(full, r)
      else entries.push([r, full])
    }
  }
  walk(p, '')
  const parts = ['d\0']
  for (const [r, full] of entries) parts.push(r, '\0', readFileSync(full), '\0')
  return sha(...parts)
}

export function hashValue(v) {
  return v === undefined ? null : sha('k\0', stableStringify(v))
}

// ===== settings.json 讀寫 =====

// 讀取設定根目錄的 settings.json。不存在視為空物件。
// 回傳 { ok, data, error }
export function readSettings(baseDir) {
  const p = join(baseDir, SETTINGS_FILE)
  if (!existsSync(p)) return { ok: true, data: {} }
  const r = readJson(p)
  if (!r.ok) return { ok: false, error: r.error }
  if (!r.data || typeof r.data !== 'object' || Array.isArray(r.data))
    return { ok: false, error: '不是 JSON 物件' }
  return { ok: true, data: r.data }
}

// 套用鍵級更新並寫回，保留其他鍵與原有鍵順序；值為 undefined 表示刪除該鍵。
// 回傳 { ok, error? }
export function writeSettingsKeys(baseDir, updates) {
  const r = readSettings(baseDir)
  if (!r.ok) return { ok: false, error: `settings.json 無法解析：${r.error}` }
  const data = r.data
  for (const [k, v] of Object.entries(updates)) {
    if (v === undefined) delete data[k]
    else data[k] = v
  }
  writeFileSync(join(baseDir, SETTINGS_FILE), JSON.stringify(data, null, 2) + '\n', 'utf8')
  return { ok: true }
}

// ===== 單元 hash（以 repo 形式計算，本機與 repo 可直接比對） =====

// 本機單元 hash。settings 鍵需傳入已讀取的 settings 物件（避免每個鍵重讀檔案）。
export function localUnitHash(claudeDir, unitPath, { settings, home }) {
  const key = settingsKeyOf(unitPath)
  if (key !== null) return hashValue(settings ? toRepoForm(settings[key], home) : undefined)
  return hashPath(join(claudeDir, unitPath))
}

// repo 中某 profile 內的單元 hash（repo 內已是 repo 形式）
export function repoUnitHash(repoDir, profileId, unitPath, { repoSettings } = {}) {
  const key = settingsKeyOf(unitPath)
  const base = join(repoDir, 'profiles', profileId)
  if (key !== null) {
    const s = repoSettings || readSettings(base).data || {}
    return hashValue(s[key])
  }
  return hashPath(join(base, unitPath))
}
