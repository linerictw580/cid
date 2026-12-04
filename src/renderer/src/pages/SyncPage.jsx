import { useEffect, useState } from 'react'
import SyncProfiles from '../components/SyncProfiles'
import ConfirmDialog from '../components/ConfirmDialog'

// 跨裝置設定同步（設計見 docs/sync-design.md v2）
// 連線私有 repo → 管理 profile 與本機訂閱 →（建置中）一鍵雙向同步
export default function SyncPage() {
  const [status, setStatus] = useState(null)
  const [scan, setScan] = useState(null)
  const [remoteUrl, setRemoteUrl] = useState('')
  const [deviceId, setDeviceId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [legacyConfirm, setLegacyConfirm] = useState(false)

  // refresh：先對齊遠端，取得其他裝置新增的 profile / 裝置
  const load = async (refresh = false) => {
    const st = await window.api.syncGetStatus({ refresh })
    setStatus(st)
    setRemoteUrl(st.remoteUrl || '')
    setDeviceId(st.deviceId || st.hostname || '')
  }

  useEffect(() => {
    // 先顯示本機快取，再於背景對齊遠端
    load().then(() => load(true))
    window.api.syncScanLocal().then(setScan)
  }, [])

  if (!status) return null

  const handleConnect = async (reinitLegacy = false) => {
    setBusy(true)
    setError(null)
    const r = await window.api.syncConnect({ remoteUrl, deviceId, reinitLegacy })
    setBusy(false)
    if (r.legacy) return setLegacyConfirm(true)
    if (!r.ok) return setError(r.error || '連線失敗')
    await load()
  }

  const handleDisconnect = async () => {
    setBusy(true)
    setError(null)
    await window.api.syncDisconnect()
    setBusy(false)
    await load()
  }

  const gitReady = status.git?.available

  return (
    <section className="page">
      <header className="page__header">
        <h1>同步</h1>
      </header>

      <div className="form">
        {/* ---- 連線 ---- */}
        {!gitReady ? (
          <div className="field">
            <span className="field__label">系統 git</span>
            <p className="field__hint field__hint--error">
              找不到系統 git。跨裝置同步以 git 為傳輸層，請先安裝 git 後回到此頁重試。
            </p>
            <button
              className="btn"
              onClick={() => window.api.openExternal('https://git-scm.com/download/win')}
            >
              前往下載 git
            </button>
          </div>
        ) : status.connected ? (
          <>
            <div className="field">
              <span className="field__label">同步 repo</span>
              <p className="field__hint sync-remote-url">
                <code>{status.remoteUrl}</code>
              </p>
            </div>
            {status.refreshError && (
              <p className="field__hint field__hint--error">
                無法取得遠端最新狀態，以下為本機快取：{status.refreshError}
              </p>
            )}

            <SyncProfiles status={status} onChanged={load} />

            <div className="field">
              <span className="field__label">同步</span>
              <p className="field__hint">一鍵雙向同步建置中。</p>
            </div>

            <div className="field">
              <button className="btn" disabled={busy} onClick={handleDisconnect}>
                {busy ? '處理中…' : '變更連線'}
              </button>
              <p className="field__hint">
                會移除本機的同步 repo 快取並清除連線設定（不影響遠端 repo 與 ~/.claude）。
              </p>
            </div>
          </>
        ) : (
          <>
            <div className="field">
              <label className="field__label" htmlFor="sync-remote">
                私有 repo URL
              </label>
              <input
                id="sync-remote"
                className="field__input"
                placeholder="https://github.com/you/claude-config.git"
                value={remoteUrl}
                onChange={(e) => setRemoteUrl(e.target.value)}
              />
              <p className="field__hint">
                請先在 GitHub / GitLab 自建一個<strong>空的私有 repo</strong>，把 URL 貼在這裡。CIM
                會 clone 下來並初始化目錄結構；認證沿用你系統 git 既有設定。
              </p>
            </div>
            <div className="field">
              <label className="field__label" htmlFor="sync-device">
                本機裝置名稱
              </label>
              <input
                id="sync-device"
                className="field__input"
                placeholder="workPC / homePC"
                value={deviceId}
                onChange={(e) => setDeviceId(e.target.value)}
              />
              <p className="field__hint">
                用來區分不同裝置的設定，僅能含英數字、底線、點與連字號。
              </p>
            </div>
            {status.legacy && (
              <p className="field__hint field__hint--error">
                目前連線的 repo 是舊版同步格式。按下方按鈕重新連線，確認後會重新初始化為新格式。
              </p>
            )}
            {error && <p className="field__hint field__hint--error">{error}</p>}
            <div className="field">
              <button className="btn btn--primary" disabled={busy} onClick={() => handleConnect()}>
                {busy ? '連線中…' : '連線並初始化'}
              </button>
            </div>
          </>
        )}

        {/* ---- 本機項目掃描（唯讀） ---- */}
        <div className="field">
          <span className="field__label">本機使用者層級設定</span>
          <p className="field__hint">
            偵測到的 <code>~/.claude</code> 可同步項目如下（機密與 <code>*.local</code>、session
            歷史永不納入）。
          </p>
          {scan &&
            (scan.items.some((i) => i.exists) ? (
              <ul className="sync-list">
                {scan.items.map((item) => (
                  <li
                    key={item.key}
                    className={`sync-list__row ${item.exists ? '' : 'is-absent'}`}
                  >
                    <span className="sync-list__name">
                      {item.label}
                      {item.type === 'dir' && item.exists && item.childCount != null && (
                        <span className="sync-list__count">· {item.childCount} 項</span>
                      )}
                    </span>
                    <span className={`sync-list__tag ${item.exists ? 'is-present' : ''}`}>
                      {item.exists ? '偵測到' : '未建立'}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="empty">尚未偵測到可同步的使用者層級設定。</p>
            ))}
        </div>
      </div>

      <ConfirmDialog
        open={legacyConfirm}
        title="重新初始化同步 repo"
        message="此 repo 是舊版同步格式，需要重新初始化：repo 內現有內容會被清空（以一個 commit 移除，仍可從 git 歷史找回）。你本機的 ~/.claude 不受影響。要繼續嗎？"
        confirmText="重新初始化"
        onConfirm={() => {
          setLegacyConfirm(false)
          handleConnect(true)
        }}
        onCancel={() => setLegacyConfirm(false)}
      />
    </section>
  )
}
