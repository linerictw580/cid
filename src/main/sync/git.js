import { execFile } from 'child_process'

// 同步的 git 傳輸層（不依賴 electron，可在 node:test 中直接使用）

// 執行 git 子指令。用 execFile 以陣列傳參，避免使用者提供的 remote URL 觸發 shell 引號/注入問題。
// 回傳 { ok, stdout, stderr }
export function runGit(args, cwd, timeout = 60000) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: (stdout || '').trim(),
        stderr: (stderr || (err && err.message) || '').trim()
      })
    })
  })
}

// 偵測系統 git 是否可用（比照 terminal.js 的 wt.exe 能力探測）。
// 只快取「可用」結果，讓使用者安裝 git 後回到本頁可重新偵測到。
let gitProbeCache = null
export async function probeGit() {
  if (gitProbeCache && gitProbeCache.available) return gitProbeCache
  const r = await runGit(['--version'], undefined, 10000)
  gitProbeCache = r.ok
    ? { available: true, version: r.stdout.replace(/^git version\s*/i, '') }
    : { available: false, version: null }
  return gitProbeCache
}

// push 是否因遠端有新 commit 而被拒（可重新對齊後重試），而非認證 / 網路等錯誤
export function isPushRejected(stderr = '') {
  return /\[rejected\]|non-fast-forward|fetch first/i.test(stderr)
}
