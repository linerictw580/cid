import { readFileSync, writeFileSync, mkdirSync } from 'fs'
import { dirname } from 'path'

// 本機同步狀態（每台裝置各自一份，不進 repo）：每個單元「上次同步成功時」的內容 hash 與所屬 profile，
// 作為三方比對的基準 B。格式：{ units: { [unitPath]: { hash, profile } } }

export function readState(statePath) {
  try {
    const s = JSON.parse(readFileSync(statePath, 'utf8'))
    return { units: (s && s.units) || {} }
  } catch {
    return { units: {} }
  }
}

export function writeState(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true })
  writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8')
}
