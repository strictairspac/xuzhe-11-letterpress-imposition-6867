import {
  applyPressCommand,
  buildDemoPressState,
  emptyPressState,
  seedLockOrders,
  type CommandOutcome,
  type LockOrder,
  type PressCommand,
  type PressState,
} from '../domain/press'
import { PRESS_STORAGE_KEY, readPressState, writePressState } from './pressStorage'
import { workspace as mainWorkspace } from './state'

const WEB_LOCK_NAME = 'xuzhe-11-press-ledger'

function initialState(): PressState {
  return readPressState() ?? emptyPressState()
}

let current: PressState = initialState()
const observers = new Set<() => void>()

function emitChange() {
  for (const refresh of observers) refresh()
}

/** 已签发锁版单目录 = 预置签发版单 + 本浏览器在「版台锁版单」页签发的演算凭证。 */
export function buildLockCatalog(): LockOrder[] {
  const main = mainWorkspace.state()
  const handoffOrders: LockOrder[] = main.handoffs.map(handoff => {
    const run = main.runs.find(item => item.id === handoff.runId)
    return {
      id: 'handoff:' + handoff.runId,
      code: (run?.id ?? handoff.runId).slice(0, 10),
      title: '锁版单（演算签发）· ' + (run?.scenario ?? '配宽演算'),
      side: 'both',
      signer: '复核员',
      signedAt: handoff.at,
      source: 'handoff' as const,
      note: handoff.note,
    }
  })
  return [...seedLockOrders, ...handoffOrders]
}

// 其它标签页提交后，本页立即恢复已存印次。
if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key !== PRESS_STORAGE_KEY) return
    const next = readPressState()
    if (next) {
      current = next
      emitChange()
    }
  })
}

/** 串行化本页内的提交，保证「两笔同时提交」也按顺序落盘、不丢更新。 */
let tail: Promise<CommandOutcome> = Promise.resolve({ ok: true, message: '' })

async function executeCommand(cmd: PressCommand): Promise<CommandOutcome> {
  // 每次执行都从存储重读，合并其它标签页已提交的台账。
  const base = readPressState() ?? current
  const result = applyPressCommand(base, cmd, buildLockCatalog())
  if (!result.ok) return { ok: false, message: result.error }
  const storageError = writePressState(result.state)
  if (storageError) return { ok: false, message: storageError }
  current = result.state
  emitChange()
  return {
    ok: true,
    duplicate: result.duplicate,
    message: result.message,
    batch: result.batch,
    record: result.record,
    scrap: result.scrap,
  }
}

async function runWithCrossTabLock(cmd: PressCommand): Promise<CommandOutcome> {
  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    // Web Locks 把同一浏览器站点下多个标签页/上下文的写临界区互斥；
    // 锁回调返回 Promise 时锁会持有到写入完成。
    return await navigator.locks.request(WEB_LOCK_NAME, () => executeCommand(cmd))
  }
  // 不支持 Web Locks 时退化为页面内队列 + 落盘前重读。
  return await executeCommand(cmd)
}

export const pressWorkspace = {
  state(): PressState {
    return current
  },
  subscribe(refresh: () => void) {
    observers.add(refresh)
    return () => { observers.delete(refresh) }
  },
  /** 提交一笔登记（建批 / 印次 / 报废）。返回面向页面的结果，错误不抛异常。 */
  dispatch(cmd: PressCommand): Promise<CommandOutcome> {
    const job = tail.then(() => runWithCrossTabLock(cmd))
    const guarded: Promise<CommandOutcome> = job.catch(() => ({
      ok: false,
      message: '登记中断，已保存的印次不会丢失；请用同一笔重试（幂等键不变，不会重复计数）。',
    }))
    tail = guarded
    return guarded
  },
  catalog(): LockOrder[] {
    return buildLockCatalog()
  },
  /** 装载覆盖全部规则的演练台账。 */
  loadDemo(): string {
    const next = buildDemoPressState()
    const error = writePressState(next)
    if (!error) {
      current = next
      emitChange()
    }
    return error
  },
  /** 清空印次台账（保留预置锁版单）。 */
  clear(): string {
    const next = emptyPressState()
    const error = writePressState(next)
    if (!error) {
      current = next
      emitChange()
    }
    return error
  },
}
