// 同步決策的選項組合與解析（給 SyncRun 的下拉選單用）。
// 下拉選單的 value 是字串：'' 代表略過，'<choice>' 或 '<choice>:<profileId>'。

export const SKIP = ''

// 選項文字依情境調整，讓使用者知道「保留」的結果是什麼
const LABELS = {
  conflict: {
    'keep-local': '保留本機（覆蓋 repo）',
    'keep-remote': '保留 repo 版本（覆蓋本機）',
    'delete-local': '刪除本機',
    'delete-remote': '從 repo 刪除'
  },
  'remote-deleted': {
    'delete-local': '刪除本機',
    'keep-local': '保留並推回 repo'
  },
  'local-deleted': {
    'delete-remote': '從 repo 刪除',
    'keep-remote': '從 repo 還原到本機'
  },
  'not-applicable': {
    'delete-local': '刪除本機',
    untrack: '保留本機，不再同步'
  }
}

// subscribedProfiles: [{ id, label }]（本機訂閱的 profile，指派只能選這些，否則推送後本機會立刻不適用）
export function optionsFor(item, subscribedProfiles) {
  const opts = [{ value: SKIP, label: '略過（下次再決定）' }]
  const subscribedIds = subscribedProfiles.map((p) => p.id)

  if (item.action === 'new') {
    for (const p of subscribedProfiles) opts.push({ value: `assign:${p.id}`, label: `同步到「${p.label}」` })
    opts.push({ value: 'ignore', label: '不同步' })
    return opts
  }

  const labels = LABELS[item.action] || {}
  for (const choice of item.options || []) {
    // 推回 repo 時，原 profile 已不存在或本機未訂閱 → 讓使用者改選 profile
    if (choice === 'keep-local' && !subscribedIds.includes(item.profile)) {
      for (const p of subscribedProfiles) {
        opts.push({ value: `keep-local:${p.id}`, label: `保留並推送到「${p.label}」` })
      }
      continue
    }
    opts.push({ value: choice, label: labels[choice] || choice })
  }
  return opts
}

// 下拉選單值 → 送給後端的決策；略過回傳 null
export function toDecision(item, value) {
  if (!value) return null
  const [choice, profile] = value.split(':')
  return profile ? { action: item.action, choice, profile } : { action: item.action, choice }
}
