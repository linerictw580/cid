import { useState } from 'react'
import Dropdown from './Dropdown'
import ConfirmDialog from './ConfirmDialog'
import { optionsFor, toDecision, SKIP } from '../syncDecisions'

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
  const [choices, setChoices] = useState({}) // unitPath → 下拉選單值
  const [confirmDelete, setConfirmDelete] = useState(null) // 待確認的刪除項目

  const profileLabel = (id) => (status.profiles.find((p) => p.id === id) || {}).label || id || '—'
  const subscribedProfiles = status.profiles.filter((p) => status.subscribed.includes(p.id))

  const check = async ({ keepResult = false } = {}) => {
    setBusy('check')
    setError(null)
    if (!keepResult) setResult(null)
    const r = await window.api.syncPreview()
    setBusy(null)
    setChoices({})
    if (!r.ok) {
      setPlan(null)
      return setError(r.error || '檢查失敗')
    }
    setPlan(r)
  }

  const decisions = () => {
    const out = {}
    for (const item of plan.items) {
      const d = toDecision(item, choices[item.path])
      if (d) out[item.path] = d
    }
    return out
  }

  const apply = async () => {
    setConfirmDelete(null)
    setBusy('apply')
    setError(null)
    setResult(null)
    const r = await window.api.syncApply(decisions())
    setBusy(null)
    if (!r.ok) {
      setError(r.error || '同步失敗')
      if (r.replan) await check({ keepResult: true })
      return
    }
    setResult(r)
    onSynced && onSynced()
    await check({ keepResult: true })
  }

  // 有刪除類決策時先彙整確認
  const requestApply = () => {
    const deletions = plan.items.filter((i) => {
      const d = toDecision(i, choices[i.path])
      return d && (d.choice === 'delete-local' || d.choice === 'delete-remote')
    })
    if (deletions.length > 0) setConfirmDelete(deletions)
    else apply()
  }

  const newItems = plan ? plan.items.filter((i) => i.action === 'new') : []
  const setAllNew = (value) => {
    setChoices((c) => {
      const next = { ...c }
      for (const i of newItems) next[i.path] = value
      return next
    })
  }
  const bulkOptions = [
    { value: SKIP, label: '全部新項目…' },
    ...subscribedProfiles.map((p) => ({ value: `assign:${p.id}`, label: `全部同步到「${p.label}」` })),
    { value: 'ignore', label: '全部設為不同步' }
  ]

  const decidedCount = plan
    ? plan.items.filter((i) => toDecision(i, choices[i.path])).length
    : 0
  const autoCount = plan ? plan.summary.push + plan.summary.pull : 0
  const undecided = plan ? plan.summary.decisions - decidedCount : 0

  return (
    <div className="field">
      <span className="field__label">同步</span>
      <div className="sync-run__bar">
        <button className="btn" disabled={!!busy} onClick={() => check()}>
          {busy === 'check' ? '檢查中…' : '檢查變更'}
        </button>
        {plan && autoCount + decidedCount > 0 && (
          <button className="btn btn--primary" disabled={!!busy} onClick={requestApply}>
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
          const deciding = sec.key === 'decide'
          return (
            <div key={sec.key} className="unit-group">
              <div className="unit-group__title">
                {sec.title}
                <span className="sync-list__count">· {items.length} 項</span>
              </div>
              {deciding && newItems.length > 1 && (
                <div className="sync-run__bulk">
                  <Dropdown value={SKIP} options={bulkOptions} onChange={setAllNew} />
                </div>
              )}
              <ul className={`sync-list ${deciding ? 'sync-list--menus' : ''}`}>
                {items.map((i) => (
                  <li key={i.path} className="sync-list__row">
                    <span className="sync-run__item">
                      <span className="sync-list__name">
                        {unitName(i)}
                        {i.sensitive && ['push', 'new', 'conflict'].includes(i.action) && (
                          <span className="sync-warn">可能含機密，請確認後再同步</span>
                        )}
                      </span>
                      {reasonOf(i, profileLabel) && (
                        <span className="sync-list__count">{reasonOf(i, profileLabel)}</span>
                      )}
                    </span>
                    {deciding ? (
                      <Dropdown
                        align="right"
                        value={choices[i.path] || SKIP}
                        options={optionsFor(i, subscribedProfiles)}
                        onChange={(v) => setChoices((c) => ({ ...c, [i.path]: v }))}
                      />
                    ) : (
                      i.profile &&
                      sec.key !== 'notice' && (
                        <span className="sync-list__tag">{profileLabel(i.profile)}</span>
                      )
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
      {plan && undecided > 0 && (
        <p className="field__hint">還有 {undecided} 個項目略過，下次同步時會再詢問。</p>
      )}

      <ConfirmDialog
        open={!!confirmDelete}
        title="確認刪除"
        message={
          confirmDelete
            ? `將刪除以下 ${confirmDelete.length} 個項目：${confirmDelete
                .map(unitName)
                .join('、')}。刪除本機的項目會先備份；從 repo 刪除後，其他裝置同步時也會詢問是否刪除。`
            : ''
        }
        confirmText="刪除並同步"
        onConfirm={apply}
        onCancel={() => setConfirmDelete(null)}
      />
    </div>
  )
}
