import { useState } from 'react'

// 一鍵雙向同步：檢查變更（對齊遠端 + 三方比對）→ 預覽 →（後續 stage）套用。

// 單元顯示名稱：settings 鍵顯示為「settings.json › key」，其餘顯示路徑
export function unitName(item) {
  return item.kind === 'key' ? `settings.json › ${item.label}` : item.path
}

// 需決定 / 提示類項目的原因說明
function reasonOf(item, profileLabel) {
  switch (item.action) {
    case 'conflict':
      if (!item.L) return '本機已刪除，但 repo 有修改'
      if (!item.R) return 'repo 已刪除，但本機有修改'
      return item.B ? '本機與 repo 都有修改' : '本機與 repo 各自新增了同名項目'
    case 'remote-deleted':
      return '已從 repo 刪除'
    case 'local-deleted':
      return '已在本機刪除'
    case 'not-applicable':
      return item.modified ? '不再套用到本機（本機有修改）' : '不再套用到本機'
    case 'new':
      return '新項目，尚未指派 profile'
    case 'name-taken':
      return `名稱已被「${profileLabel(item.profile)}」使用，本機的這份不會同步`
    case 'duplicate':
      return `同時出現在多個 profile：${(item.profiles || []).map(profileLabel).join('、')}`
    case 'error':
      return item.error
    default:
      return ''
  }
}

const SECTIONS = [
  { key: 'push', title: '推送到 repo', match: (i) => i.action === 'push' },
  { key: 'pull', title: '從 repo 拉取', match: (i) => i.action === 'pull' },
  {
    key: 'decide',
    title: '需要你決定',
    match: (i) => ['conflict', 'remote-deleted', 'local-deleted', 'not-applicable', 'new'].includes(i.action)
  },
  {
    key: 'notice',
    title: '提示',
    match: (i) => ['name-taken', 'duplicate', 'error'].includes(i.action)
  }
]

function resultText(r) {
  const c = r.counts
  const parts = []
  if (c.push) parts.push(`推送 ${c.push}`)
  if (c.pull) parts.push(`拉取 ${c.pull}`)
  if (c.deleteLocal) parts.push(`刪除本機 ${c.deleteLocal}`)
  if (c.deleteRemote) parts.push(`從 repo 刪除 ${c.deleteRemote}`)
  if (c.ignore) parts.push(`設為不同步 ${c.ignore}`)
  if (c.untrack) parts.push(`停止追蹤 ${c.untrack}`)
  return parts.length ? `同步完成：${parts.join('、')}。` : '同步完成，沒有變更。'
}

export default function SyncRun({ status, onSynced }) {
  const [busy, setBusy] = useState(null) // 'check' | 'apply' | null
  const [error, setError] = useState(null)
  const [plan, setPlan] = useState(null)
  const [result, setResult] = useState(null)

  const profileLabel = (id) => (status.profiles.find((p) => p.id === id) || {}).label || id || '—'

  const check = async ({ keepResult = false } = {}) => {
    setBusy('check')
    setError(null)
    if (!keepResult) setResult(null)
    const r = await window.api.syncPreview()
    setBusy(null)
    if (!r.ok) {
      setPlan(null)
      return setError(r.error || '檢查失敗')
    }
    setPlan(r)
  }

  const apply = async (decisions = {}) => {
    setBusy('apply')
    setError(null)
    setResult(null)
    const r = await window.api.syncApply(decisions)
    setBusy(null)
    if (!r.ok) {
      setError(r.error || '同步失敗')
      if (r.replan) await check()
      return
    }
    setResult(r)
    onSynced && onSynced()
    await check({ keepResult: true })
  }

  const autoCount = plan ? plan.summary.push + plan.summary.pull : 0

  return (
    <div className="field">
      <span className="field__label">同步</span>
      <div className="sync-run__bar">
        <button className="btn" disabled={!!busy} onClick={() => check()}>
          {busy === 'check' ? '檢查中…' : '檢查變更'}
        </button>
        {plan && autoCount > 0 && (
          <button className="btn btn--primary" disabled={!!busy} onClick={() => apply()}>
            {busy === 'apply' ? '同步中…' : '套用同步'}
          </button>
        )}
        {plan && (
          <span className="field__hint">
            推送 {plan.summary.push}、拉取 {plan.summary.pull}、需決定 {plan.summary.decisions}
            、已同步 {plan.summary.inSync}
          </span>
        )}
      </div>
      {status.lastSyncAt && !plan && (
        <p className="field__hint">上次同步：{new Date(status.lastSyncAt).toLocaleString()}</p>
      )}
      {error && <p className="field__hint field__hint--error">{error}</p>}
      {result && (
        <p className="field__hint">
          {resultText(result)}
          {result.backupDir && (
            <>
              {' '}本機被覆寫 / 刪除的檔案已備份，
              <button className="link-btn" onClick={() => window.api.syncOpenBackup(result.backupDir)}>
                開啟備份資料夾
              </button>
              。
            </>
          )}
        </p>
      )}

      {plan &&
        SECTIONS.map((sec) => {
          const items = plan.items.filter(sec.match)
          if (items.length === 0) return null
          return (
            <div key={sec.key} className="unit-group">
              <div className="unit-group__title">
                {sec.title}
                <span className="sync-list__count">· {items.length} 項</span>
              </div>
              <ul className="sync-list">
                {items.map((i) => (
                  <li key={i.path} className="sync-list__row">
                    <span className="sync-run__item">
                      <span className="sync-list__name">{unitName(i)}</span>
                      {reasonOf(i, profileLabel) && (
                        <span className="sync-list__count">{reasonOf(i, profileLabel)}</span>
                      )}
                    </span>
                    {i.profile && sec.key !== 'notice' && (
                      <span className="sync-list__tag">{profileLabel(i.profile)}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )
        })}

      {plan && plan.items.every((i) => i.action === 'none') && (
        <p className="field__hint">本機與 repo 已同步，沒有需要處理的項目。</p>
      )}
      {plan && plan.summary.decisions > 0 && (
        <p className="field__hint">「需要你決定」的項目暫不處理（決策介面建置中），套用同步只會執行推送與拉取。</p>
      )}
    </div>
  )
}
