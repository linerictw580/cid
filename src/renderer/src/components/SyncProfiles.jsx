import { useState } from 'react'
import ConfirmDialog from './ConfirmDialog'

// profile 管理（新增 / 改名 / 刪除）與本機訂閱。
// 每個操作都會在同步 repo 產生一個 commit 並推送，完成後呼叫 onChanged 重新載入狀態。
export default function SyncProfiles({ status, onChanged }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [newLabel, setNewLabel] = useState('')
  const [editing, setEditing] = useState(null) // { id, label }
  const [deleting, setDeleting] = useState(null) // profile

  const run = async (fn) => {
    setBusy(true)
    setError(null)
    const r = await fn()
    setBusy(false)
    if (!r.ok) {
      setError(r.error || '操作失敗')
      return false
    }
    await onChanged()
    return true
  }

  const handleAdd = async () => {
    if (await run(() => window.api.syncAddProfile(newLabel))) setNewLabel('')
  }

  const handleRename = async () => {
    if (await run(() => window.api.syncRenameProfile(editing.id, editing.label))) setEditing(null)
  }

  const handleDelete = async () => {
    const p = deleting
    setDeleting(null)
    await run(() => window.api.syncDeleteProfile(p.id))
  }

  const toggleSub = (id) => {
    const custom = status.subscribed.filter((x) => x !== 'common')
    const next = custom.includes(id) ? custom.filter((x) => x !== id) : [...custom, id]
    run(() => window.api.syncSetSubscriptions(next))
  }

  const labelOf = (id) => (status.profiles.find((p) => p.id === id) || {}).label || id

  return (
    <>
      <div className="field">
        <span className="field__label">Profile</span>
        <p className="field__hint">
          每個設定項目屬於一個 profile，每台裝置套用它訂閱的 profile。「通用」為內建，所有裝置都會套用。
        </p>
        <ul className="sync-list">
          {status.profiles.map((p) => (
            <li key={p.id} className="sync-list__row">
              {editing && editing.id === p.id ? (
                <>
                  <input
                    className="field__input profile-row__input"
                    value={editing.label}
                    autoFocus
                    onChange={(e) => setEditing({ ...editing, label: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleRename()
                      if (e.key === 'Escape') setEditing(null)
                    }}
                  />
                  <span className="profile-row__actions">
                    <button className="btn btn--sm btn--primary" disabled={busy} onClick={handleRename}>
                      儲存
                    </button>
                    <button className="btn btn--sm" disabled={busy} onClick={() => setEditing(null)}>
                      取消
                    </button>
                  </span>
                </>
              ) : (
                <>
                  <label className="checkbox">
                    <input
                      type="checkbox"
                      checked={status.subscribed.includes(p.id)}
                      disabled={busy || p.builtin}
                      onChange={() => toggleSub(p.id)}
                    />
                    {p.label}
                    {p.builtin && <span className="sync-list__count">· 內建</span>}
                  </label>
                  {!p.builtin && (
                    <span className="profile-row__actions">
                      <button
                        className="btn btn--sm"
                        disabled={busy}
                        onClick={() => setEditing({ id: p.id, label: p.label })}
                      >
                        改名
                      </button>
                      <button className="btn btn--sm" disabled={busy} onClick={() => setDeleting(p)}>
                        刪除
                      </button>
                    </span>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
        <p className="field__hint">勾選代表本機（{status.deviceId}）訂閱該 profile。</p>
        <div className="profile-add">
          <input
            className="field__input"
            placeholder="新 profile 名稱，如 工作 / 家裡"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleAdd()}
          />
          <button className="btn" disabled={busy || !newLabel.trim()} onClick={handleAdd}>
            新增
          </button>
        </div>
        {busy && <p className="field__hint">同步到 repo 中…</p>}
        {error && <p className="field__hint field__hint--error">{error}</p>}
      </div>

      <div className="field">
        <span className="field__label">裝置</span>
        <ul className="sync-list">
          {status.devices.map((d) => (
            <li key={d.id} className="sync-list__row">
              <span className="sync-list__name">
                {d.label}
                {d.id === status.deviceId && <span className="sync-list__count">· 本機</span>}
              </span>
              <span className="sync-list__count">
                {['common', ...(d.profiles || [])].map(labelOf).join('、')}
              </span>
            </li>
          ))}
        </ul>
      </div>

      <ConfirmDialog
        open={!!deleting}
        title="刪除 profile"
        message={deleting ? `確定要刪除「${deleting.label}」？只有 profile 內沒有任何項目時才能刪除。` : ''}
        confirmText="刪除"
        onConfirm={handleDelete}
        onCancel={() => setDeleting(null)}
      />
    </>
  )
}
