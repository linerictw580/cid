import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  defaultManifest,
  addProfile,
  renameProfile,
  deleteProfile,
  registerDevice,
  setDeviceProfiles,
  effectiveProfiles,
  validateDeviceId
} from '../src/main/sync/manifest.js'

// common 是所有裝置都會套用的保底 profile：若能被改名或刪除，
// 新裝置就可能拿不到任何通用設定，所以必須鎖死。
test('內建 common 不可改名、不可刪除', () => {
  const m = defaultManifest()
  assert.equal(renameProfile(m, 'common', 'x').ok, false)
  assert.equal(deleteProfile(m, 'common', true).ok, false)
  assert.equal(m.profiles.length, 1)
})

// id 作為 repo 目錄名，改名只改 label 才不需要搬動 repo 內的檔案
test('改名只改 label，id 不變', () => {
  const m = defaultManifest()
  const { profile } = addProfile(m, '工作')
  assert.ok(renameProfile(m, profile.id, '公司').ok)
  const p = m.profiles.find((x) => x.id === profile.id)
  assert.equal(p.label, '公司')
})

// 名稱重複會讓使用者在 UI 上分不出要訂閱哪一個
test('profile 名稱不可空白、不可重複（不分大小寫）', () => {
  const m = defaultManifest()
  assert.equal(addProfile(m, '   ').ok, false)
  assert.ok(addProfile(m, 'Work').ok)
  assert.equal(addProfile(m, 'work').ok, false)
  assert.equal(addProfile(m, '通用').ok, false)
})

// 刪除仍有項目的 profile 會讓這些設定從所有訂閱裝置上消失，必須先清空
test('profile 內還有項目時不可刪除；刪除後從所有裝置的訂閱移除', () => {
  const m = defaultManifest()
  const { profile } = addProfile(m, '工作')
  registerDevice(m, 'workDesktop')
  setDeviceProfiles(m, 'workDesktop', [profile.id])

  assert.equal(deleteProfile(m, profile.id, false).ok, false)
  assert.ok(deleteProfile(m, profile.id, true).ok)
  assert.deepEqual(m.devices[0].profiles, [])
})

// common 隱含訂閱，不應出現在 devices[].profiles；未知 id 不能寫進 manifest
test('訂閱只保留存在的自訂 profile，common 一律生效', () => {
  const m = defaultManifest()
  const { profile } = addProfile(m, '工作')
  registerDevice(m, 'pc')
  setDeviceProfiles(m, 'pc', ['common', profile.id, 'p-ghost', profile.id])
  assert.deepEqual(m.devices[0].profiles, [profile.id])
  assert.deepEqual(effectiveProfiles(m, 'pc'), ['common', profile.id])
  assert.deepEqual(effectiveProfiles(m, 'unknown'), ['common'])
})

test('重複註冊同一裝置不會產生重複項目', () => {
  const m = defaultManifest()
  assert.equal(registerDevice(m, 'pc').added, true)
  assert.equal(registerDevice(m, 'pc').added, false)
  assert.equal(m.devices.length, 1)
})

// 裝置名稱會用在 commit 訊息與未來的路徑上，限制字元避免路徑 / 引號問題
test('裝置名稱只允許英數字、底線、點、連字號', () => {
  assert.equal(validateDeviceId('work-PC_1.a'), null)
  assert.ok(validateDeviceId(''))
  assert.ok(validateDeviceId('公司電腦'))
  assert.ok(validateDeviceId('a b'))
})
