import type { Handoff, Snapshot } from './types'
import type { PressSettlement, PressState } from '../domain/press'
import { meta } from './workspace'

export function exportHandoff(run: Snapshot, handoff?: Handoff) {
  const text = JSON.stringify({ workspace: meta.title, run, handoff: handoff ?? null }, null, 2)
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }))
  const anchor = Object.assign(document.createElement('a'), {
    href: url,
    download: meta.slug + '-' + run.id.slice(0, 8) + '.json',
  })
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function exportPressLedger(state: PressState, settlement: PressSettlement) {
  const payload = {
    workspace: meta.title,
    module: '锁版印次台账',
    exportedAt: new Date().toISOString(),
    rules: [
      '每批开印前选定正反面已签发锁版单，中途不换版。',
      '按纸号登记印次，背面先报也照收；同一事务幂等重试不重复计数。',
      '同纸两面均用批次指定版才计成品，错版纸报废。',
      '报废纸立墓碑，晚到印次不使其重回成品；换纸补同一份号。',
      '两班并报时同一份号至多一张成品。',
    ],
    state,
    settlement,
  }
  const text = JSON.stringify(payload, null, 2)
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }))
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const anchor = Object.assign(document.createElement('a'), {
    href: url,
    download: meta.slug + '-press-ledger-' + stamp + '.json',
  })
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
