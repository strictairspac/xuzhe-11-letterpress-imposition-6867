/**
 * 节目卡两班正反面印次台账 —— 纯领域引擎。
 *
 * 业务不变量（与需求逐条对应）：
 * 1. 每批开印前必须从「已签发的锁版单」中选定正面版与背面版；批次建立后版单不可更换。
 * 2. 按纸号登记印次，正面/背面到达顺序不限（背面先报也照收）。
 * 3. 每笔登记带 txnKey 幂等键；重复重试同一笔只返回已存记录，不重复计数。
 * 4. 同一纸号两面都使用批次指定版才是成品；任一印次用错版即整纸报废。
 * 5. 报废以纸号为永久墓碑：之后晚到的印次照常留存，但永远不能让该纸重回成品。
 * 6. 报废后可用新纸补同一份号；同一份号在任意时刻至多一张成品（两班并报由结算器
 *    按完成次序确定性选出唯一中标纸，其余合格纸记为重复超交）。
 */

export type PressSide = 'front' | 'back'
export type ShiftName = '午班' | '晚班'

/** 已签发的锁版单（版单主数据） */
export interface LockOrder {
  id: string
  /** 版号 */
  code: string
  /** 版单名称 */
  title: string
  /** 适用印面；both 表示可任一面使用 */
  side: PressSide | 'both'
  signer: string
  signedAt: string
  source: 'seed' | 'handoff'
  note?: string
}

/** 印刷批次：开印前定好正反面各用哪张已签发锁版单 */
export interface PressBatch {
  id: string
  /** 批次号，人工可读 */
  code: string
  title: string
  /** 定版班次 */
  shift: string
  frontLockId: string
  backLockId: string
  createdAt: string
  /** 首笔印次登记时间；此后视为已开印、版单冻结 */
  sealedAt?: string
  /** 建立批次这笔事务的幂等键 */
  txnKey: string
}

/** 一笔印次登记（按纸号 + 印面） */
export interface ImpressionRecord {
  id: string
  txnKey: string
  batchId: string
  /** 提交班次（两班同时提交时用于区分来源） */
  shift: string
  side: PressSide
  /** 纸号（物理纸） */
  paperNo: string
  /** 份号（节目卡编号，补纸补的是同一份号） */
  copyNo: string
  /** 该笔印次实际使用的锁版单 */
  lockId: string
  /** 全局印次序号，从 1 起 */
  seq: number
  at: string
}

/** 报废记录：按纸号立墓碑 */
export interface ScrapRecord {
  id: string
  txnKey: string
  paperNo: string
  copyNo: string
  batchId?: string
  reason: 'wrong-plate' | 'manual'
  detail?: string
  at: string
}

/** 事务幂等索引 */
export interface TxnEntry {
  key: string
  kind: 'batch' | 'impression' | 'scrap'
  resultId: string
  at: string
}

export interface PressState {
  version: 1
  batches: PressBatch[]
  impressions: ImpressionRecord[]
  scraps: ScrapRecord[]
  txns: TxnEntry[]
  /** 下一笔印次序号 */
  seq: number
}

export type PressCommand =
  | {
      kind: 'createBatch'
      txnKey: string
      code: string
      title: string
      shift: string
      frontLockId: string
      backLockId: string
      at: string
    }
  | {
      kind: 'registerImpression'
      txnKey: string
      batchId: string
      shift: string
      side: PressSide
      paperNo: string
      copyNo: string
      lockId: string
      at: string
    }
  | {
      kind: 'scrapPaper'
      txnKey: string
      paperNo: string
      copyNo?: string
      batchId?: string
      reason?: 'manual' | 'wrong-plate'
      detail?: string
      at: string
    }

export interface CommandOutcome {
  ok: boolean
  /** 幂等重试或重复报废时为 true：状态未新增业务记录 */
  duplicate?: boolean
  message: string
  batch?: PressBatch
  record?: ImpressionRecord
  scrap?: ScrapRecord
}

export type CommandResult =
  | ({ ok: true; state: PressState } & CommandOutcome)
  | { ok: false; error: string }

export function emptyPressState(): PressState {
  return { version: 1, batches: [], impressions: [], scraps: [], txns: [], seq: 0 }
}

function uid(prefix: string): string {
  const rand = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    : Math.random().toString(36).slice(2, 14)
  return `${prefix}-${Date.now().toString(36)}-${rand}`
}

function clean(value: string): string {
  return value.trim()
}

function timeMs(value: string): number {
  const t = Date.parse(value)
  return Number.isFinite(t) ? t : 0
}

/** 预置的已签发锁版单（演示主数据，始终可用） */
export const seedLockOrders: LockOrder[] = [
  {
    id: 'LD-F-01',
    code: 'ZB-KA-F1',
    title: '节目卡正面锁版单 · 题头与六场目录',
    side: 'front',
    signer: '沈复核',
    signedAt: '2026-12-03T08:30:00.000Z',
    source: 'seed',
    note: '168 点版框，正面按午班空铅盘配宽组合锁版。',
  },
  {
    id: 'LD-B-01',
    code: 'ZB-KA-B1',
    title: '节目卡背面锁版单 · 鸣谢与场地',
    side: 'back',
    signer: '沈复核',
    signedAt: '2026-12-03T08:42:00.000Z',
    source: 'seed',
    note: '背面落款、角标与演出场地版。',
  },
  {
    id: 'LD-F-02',
    code: 'ZB-KA-F0',
    title: '节目卡正面旧版 · 题头备用',
    side: 'front',
    signer: '沈复核',
    signedAt: '2026-12-02T16:10:00.000Z',
    source: 'seed',
    note: '上一版题头，仅作试印留存；本批不得顶替指定正面版。',
  },
  {
    id: 'LD-B-02',
    code: 'ZB-KA-B0',
    title: '节目卡背面旧版 · 鸣谢备用',
    side: 'back',
    signer: '沈复核',
    signedAt: '2026-12-02T16:20:00.000Z',
    source: 'seed',
    note: '旧落款版，误用即按错版报废处理。',
  },
]

export function lockCatalogIndex(catalog: readonly LockOrder[]): Map<string, LockOrder> {
  return new Map(catalog.map(order => [order.id, order]))
}

/**
 * 对一笔命令做纯函数归约。成功时返回新状态（永不原地修改），
 * 失败时返回错误且调用方不应落盘。
 */
export function applyPressCommand(
  state: PressState,
  cmd: PressCommand,
  catalog: readonly LockOrder[],
): CommandResult {
  const catalogIndex = lockCatalogIndex(catalog)

  // —— 幂等：同一 txnKey 重试，原样返回已存结果 ——
  const existingTxn = state.txns.find(txn => txn.key === cmd.txnKey)
  if (existingTxn) {
    if (cmd.kind === 'createBatch') {
      const batch = state.batches.find(item => item.id === existingTxn.resultId)
      if (batch) {
        return { ok: true, state, duplicate: true, batch, message: `批次 ${batch.code} 已按该笔事务建立，重试未重复建批。` }
      }
    } else if (cmd.kind === 'registerImpression') {
      const record = state.impressions.find(item => item.id === existingTxn.resultId)
      if (record) {
        return {
          ok: true, state, duplicate: true, record,
          message: `该笔印次已登记（第 ${record.seq} 印次 · 纸号 ${record.paperNo}），重试未重复计数。`,
        }
      }
    } else {
      const scrap = state.scraps.find(item => item.id === existingTxn.resultId)
      if (scrap) {
        return { ok: true, state, duplicate: true, scrap, message: `纸号 ${scrap.paperNo} 的报废登记已存在，重试未重复处理。` }
      }
    }
    // 事务索引在但结果丢失（数据损坏）时，落到正常校验流程重新处理。
  }

  if (cmd.kind === 'createBatch') {
    const code = clean(cmd.code)
    const shift = clean(cmd.shift)
    const frontLockId = clean(cmd.frontLockId)
    const backLockId = clean(cmd.backLockId)
    if (!cmd.txnKey.trim()) return { ok: false, error: '缺少事务幂等键，无法保证重试不重复。' }
    if (!code) return { ok: false, error: '请填写批次号。' }
    if (state.batches.some(batch => batch.code === code)) return { ok: false, error: `批次号 ${code} 已存在，请换一个批次号。` }
    if (!shift) return { ok: false, error: '请选择定版班次。' }
    if (!frontLockId || !backLockId) return { ok: false, error: '开印前必须分别选定正面与背面的已签发锁版单。' }
    const frontOrder = catalogIndex.get(frontLockId)
    const backOrder = catalogIndex.get(backLockId)
    if (!frontOrder) return { ok: false, error: '正面所用锁版单不是已签发记录，请重新选择。' }
    if (!backOrder) return { ok: false, error: '背面所用锁版单不是已签发记录，请重新选择。' }
    if (frontLockId === backLockId) return { ok: false, error: '正面与背面必须使用两张不同的已签发锁版单。' }
    if (frontOrder.side === 'back') return { ok: false, error: `${frontOrder.code} 是背面版单，不能指定为正面版。` }
    if (backOrder.side === 'front') return { ok: false, error: `${backOrder.code} 是正面版单，不能指定为背面版。` }

    const batch: PressBatch = {
      id: uid('B'),
      code,
      title: clean(cmd.title) || code,
      shift,
      frontLockId,
      backLockId,
      createdAt: cmd.at,
      txnKey: cmd.txnKey,
    }
    const next: PressState = {
      ...state,
      batches: [...state.batches, batch],
      txns: [...state.txns, { key: cmd.txnKey, kind: 'batch', resultId: batch.id, at: cmd.at }],
    }
    return { ok: true, state: next, batch, message: `批次 ${code} 已定版：正面 ${frontOrder.code} / 背面 ${backOrder.code}，开印后中途不换版。` }
  }

  if (cmd.kind === 'registerImpression') {
    const paperNo = clean(cmd.paperNo)
    const copyNo = clean(cmd.copyNo)
    const shift = clean(cmd.shift)
    const lockId = clean(cmd.lockId)
    const batchId = clean(cmd.batchId)
    if (!cmd.txnKey.trim()) return { ok: false, error: '缺少事务幂等键，无法保证重试不重复。' }
    if (!batchId) return { ok: false, error: '请先选择印刷批次。' }
    const batch = state.batches.find(item => item.id === batchId)
    if (!batch) return { ok: false, error: '所选批次不存在，请先在锁版页面定版建批。' }
    if (cmd.side !== 'front' && cmd.side !== 'back') return { ok: false, error: '印面只能是正面或背面。' }
    if (!paperNo) return { ok: false, error: '请填写纸号（按纸号登记印次）。' }
    if (paperNo.length > 40) return { ok: false, error: '纸号过长（至多 40 个字符）。' }
    if (!copyNo) return { ok: false, error: '请填写份号（节目卡编号，换纸补的是同一份号）。' }
    if (copyNo.length > 40) return { ok: false, error: '份号过长（至多 40 个字符）。' }
    if (!shift) return { ok: false, error: '请选择提交班次。' }
    const lockOrder = catalogIndex.get(lockId)
    if (!lockOrder) return { ok: false, error: '实际用版必须选择一张已签发的锁版单。' }

    // 同一物理纸号不能跨批次登记（纸属于某一批的定版组合）。
    const crossBatch = state.impressions.find(record => record.paperNo === paperNo && record.batchId !== batchId)
    if (crossBatch) {
      const other = state.batches.find(item => item.id === crossBatch.batchId)
      return { ok: false, error: `纸号 ${paperNo} 已在批次 ${other?.code ?? crossBatch.batchId} 登记，不能跨批使用。` }
    }

    const seq = state.seq + 1
    const record: ImpressionRecord = {
      id: uid('I'),
      txnKey: cmd.txnKey,
      batchId,
      shift,
      side: cmd.side,
      paperNo,
      copyNo,
      lockId,
      seq,
      at: cmd.at,
    }
    // 首笔印次落地时冻结批次版单（定义上批次已不可改，这里记录开印时间供页面提示）。
    const isFirstImpressionOfBatch = !state.impressions.some(item => item.batchId === batchId)
    const batches = isFirstImpressionOfBatch
      ? state.batches.map(item => item.id === batchId && !item.sealedAt ? { ...item, sealedAt: cmd.at } : item)
      : state.batches
    const next: PressState = {
      ...state,
      seq,
      impressions: [...state.impressions, record],
      batches,
      txns: [...state.txns, { key: cmd.txnKey, kind: 'impression', resultId: record.id, at: cmd.at }],
    }
    const designated = cmd.side === 'front' ? batch.frontLockId : batch.backLockId
    const correct = lockId === designated
    const sideLabel = cmd.side === 'front' ? '正面' : '背面'
    const message = correct
      ? `已登记 ${sideLabel} 印次 #${seq}：纸号 ${paperNo} / 份号 ${copyNo}，用版与批次指定一致。`
      : `已登记 ${sideLabel} 印次 #${seq}：纸号 ${paperNo} / 份号 ${copyNo}，但实际用版 ${lockOrder.code} 与本批指定版不符，该纸将按错版报废处理。`
    return { ok: true, state: next, record, message }
  }

  // scrapPaper
  const paperNo = clean(cmd.paperNo)
  if (!cmd.txnKey.trim()) return { ok: false, error: '缺少事务幂等键，无法保证重试不重复。' }
  if (!paperNo) return { ok: false, error: '请填写要报废的纸号。' }
  const already = state.scraps.find(scrap => scrap.paperNo === paperNo)
  if (already) {
    return { ok: true, state, duplicate: true, scrap: already, message: `纸号 ${paperNo} 已登记报废（${already.reason === 'wrong-plate' ? '错版' : '人工报废'}），保持报废墓碑，不重复登记。` }
  }
  const paperRecords = state.impressions.filter(record => record.paperNo === paperNo)
  const copyNo = clean(cmd.copyNo ?? '') || paperRecords[0]?.copyNo || ''
  if (!copyNo) return { ok: false, error: `纸号 ${paperNo} 没有登记过印次，请同时填写要补的份号。` }
  const copyConflict = paperRecords.some(record => record.copyNo !== copyNo)
  if (copyConflict) return { ok: false, error: `纸号 ${paperNo} 关联的份号与填写的 ${copyNo} 不一致。` }
  const batchId = clean(cmd.batchId ?? '') || paperRecords[0]?.batchId
  const scrap: ScrapRecord = {
    id: uid('S'),
    txnKey: cmd.txnKey,
    paperNo,
    copyNo,
    batchId: batchId || undefined,
    reason: cmd.reason === 'wrong-plate' ? 'wrong-plate' : 'manual',
    detail: clean(cmd.detail ?? '') || undefined,
    at: cmd.at,
  }
  const next: PressState = {
    ...state,
    scraps: [...state.scraps, scrap],
    txns: [...state.txns, { key: cmd.txnKey, kind: 'scrap', resultId: scrap.id, at: cmd.at }],
  }
  return { ok: true, state: next, scrap, message: `纸号 ${paperNo}（份号 ${copyNo}）已报废并立墓碑；可用新纸补同一份号，晚到记录不会使其重回成品。` }
}

// —————————————————————————— 结算投影 ——————————————————————————

export type PaperStatus =
  | 'finished'      // 该纸是所在份号唯一中标成品
  | 'qualified'     // 两面齐且全对，但同份号已有更早中标纸（结算中间态）
  | 'duplicate'     // 合格但未中选：两班并报产生的重复成品纸
  | 'wrong-plate'    // 存在错版印次，派生报废
  | 'scrapped'       // 人工报废墓碑
  | 'incomplete'    // 两面未齐

export interface SideTrace {
  side: PressSide
  records: ImpressionRecord[]
  /** 该面是否至少有一笔使用批次指定版 */
  hasDesignated: boolean
  /** 是否存在该面的错版印次 */
  hasWrongPlate: boolean
  designatedLockId?: string
}

export interface PaperSettlement {
  paperNo: string
  copyNo: string
  batchId?: string
  shifts: string[]
  records: ImpressionRecord[]
  front: SideTrace
  back: SideTrace
  complete: boolean
  /** 任一笔印次用错版 */
  wrongPlate: boolean
  explicitScrap?: ScrapRecord
  /** 最终是否被报废剔除（人工墓碑或错版） */
  excluded: boolean
  status: PaperStatus
  /** 两面各自首次登记时间的较晚者（齐套时刻） */
  completeAt?: number
  /** 完成齐套那笔的全局序号，用于并发确定性排序 */
  completionSeq?: number
}

export type CopyStatus = 'finished' | 'replacing' | 'scrapped' | 'pending'

export interface CopySettlement {
  copyNo: string
  papers: PaperSettlement[]
  winnerPaperNo?: string
  status: CopyStatus
}

export interface PressSettlement {
  papers: PaperSettlement[]
  copies: CopySettlement[]
  /** 成品份数 = 每份号至多 1 */
  finishedCopies: number
  finishedSheets: number
  manualScrapPapers: number
  wrongPlatePapers: number
  excludedPapers: number
  incompletePapers: number
  duplicatePapers: number
  impressionCount: number
  scrapCount: number
  batchCount: number
}

function buildSideTrace(records: ImpressionRecord[], side: PressSide, batch: PressBatch | undefined): SideTrace {
  const sideRecords = records.filter(record => record.side === side).sort((a, b) => a.seq - b.seq)
  const designatedLockId = side === 'front' ? batch?.frontLockId : batch?.backLockId
  return {
    side,
    records: sideRecords,
    designatedLockId,
    hasDesignated: sideRecords.some(record => record.lockId === designatedLockId),
    hasWrongPlate: !!designatedLockId && sideRecords.some(record => record.lockId !== designatedLockId),
  }
}

export function settlePress(state: PressState): PressSettlement {
  const batchById = new Map(state.batches.map(batch => [batch.id, batch]))
  const scrapByPaper = new Map(state.scraps.map(scrap => [scrap.paperNo, scrap]))

  // 纸号 -> 记录（含只有报废记录的纸）
  const paperNos = new Set<string>()
  const recordsByPaper = new Map<string, ImpressionRecord[]>()
  for (const record of state.impressions) {
    paperNos.add(record.paperNo)
    const list = recordsByPaper.get(record.paperNo) ?? []
    list.push(record)
    recordsByPaper.set(record.paperNo, list)
  }
  for (const scrap of state.scraps) paperNos.add(scrap.paperNo)

  const papers: PaperSettlement[] = []
  const copyToPapers = new Map<string, PaperSettlement[]>()

  for (const paperNo of paperNos) {
    const records = (recordsByPaper.get(paperNo) ?? []).slice().sort((a, b) => a.seq - b.seq)
    const explicitScrap = scrapByPaper.get(paperNo)
    const batchId = records[0]?.batchId ?? explicitScrap?.batchId
    const batch = batchId ? batchById.get(batchId) : undefined
    const front = buildSideTrace(records, 'front', batch)
    const back = buildSideTrace(records, 'back', batch)
    const complete = front.records.length > 0 && back.records.length > 0
    const wrongPlate = front.hasWrongPlate || back.hasWrongPlate
    const copyNo = records[0]?.copyNo ?? explicitScrap?.copyNo ?? ''
    const shifts = [...new Set(records.map(record => record.shift))]

    let completeAt: number | undefined
    let completionSeq: number | undefined
    if (complete) {
      const firstFront = front.records[0]
      const firstBack = back.records[0]
      completeAt = Math.max(timeMs(firstFront.at), timeMs(firstBack.at))
      completionSeq = Math.max(firstFront.seq, firstBack.seq)
    }

    const excluded = !!explicitScrap || wrongPlate
    let status: PaperStatus
    if (explicitScrap) status = 'scrapped'
    else if (wrongPlate) status = 'wrong-plate'
    else if (!complete) status = 'incomplete'
    else status = 'qualified'

    const paper: PaperSettlement = {
      paperNo, copyNo, batchId, shifts, records, front, back,
      complete, wrongPlate, explicitScrap, excluded, status, completeAt, completionSeq,
    }
    papers.push(paper)
    if (copyNo) {
      const list = copyToPapers.get(copyNo) ?? []
      list.push(paper)
      copyToPapers.set(copyNo, list)
    }
  }

  // 份号级裁决：合格纸按齐套时刻 / 完成序号 / 纸号确定性排序，唯一中标。
  const copies: CopySettlement[] = []
  for (const [copyNo, copyPapers] of copyToPapers) {
    const candidates = copyPapers
      .filter(paper => paper.status === 'qualified')
      .sort((a, b) =>
        (a.completeAt ?? 0) - (b.completeAt ?? 0)
        || (a.completionSeq ?? 0) - (b.completionSeq ?? 0)
        || a.paperNo.localeCompare(b.paperNo, 'zh-CN'))
    const winner = candidates[0]
    let copyStatus: CopyStatus
    if (winner) {
      winner.status = 'finished'
      for (const loser of candidates.slice(1)) loser.status = 'duplicate'
      copyStatus = 'finished'
    } else if (copyPapers.some(paper => paper.status === 'incomplete' || paper.status === 'qualified')) {
      copyStatus = 'pending'
    } else if (copyPapers.some(paper => paper.excluded)) {
      // 只有报废/错版纸：若存在尚未齐套的补纸则是补纸中，否则整份已废待补。
      copyStatus = copyPapers.some(paper => paper.status === 'incomplete') ? 'replacing' : 'scrapped'
    } else {
      copyStatus = 'pending'
    }
    copies.push({ copyNo, papers: copyPapers.sort((a, b) => a.paperNo.localeCompare(b.paperNo, 'zh-CN')), winnerPaperNo: winner?.paperNo, status: copyStatus })
  }
  copies.sort((a, b) => a.copyNo.localeCompare(b.copyNo, 'zh-CN', { numeric: true }))
  papers.sort((a, b) => a.paperNo.localeCompare(b.paperNo, 'zh-CN', { numeric: true }))

  return {
    papers,
    copies,
    finishedCopies: copies.filter(copy => copy.status === 'finished').length,
    finishedSheets: papers.filter(paper => paper.status === 'finished').length,
    manualScrapPapers: papers.filter(paper => paper.status === 'scrapped').length,
    wrongPlatePapers: papers.filter(paper => paper.status === 'wrong-plate').length,
    excludedPapers: papers.filter(paper => paper.excluded).length,
    incompletePapers: papers.filter(paper => paper.status === 'incomplete').length,
    duplicatePapers: papers.filter(paper => paper.status === 'duplicate').length,
    impressionCount: state.impressions.length,
    scrapCount: state.scraps.length,
    batchCount: state.batches.length,
  }
}

/** 解析锁版单显示名（兼容本浏览器签发的演算凭证锁版单） */
export function describeLockOrder(id: string, catalog: readonly LockOrder[]): string {
  const order = catalog.find(item => item.id === id)
  if (!order) return id
  return `${order.code} · ${order.title}`
}

export const SIDE_LABEL: Record<PressSide, string> = { front: '正面', back: '背面' }

/**
 * 演练台账：用命令归约生成一份覆盖全部关键情形的样例，
 * 同时作为引擎自身的可执行验收脚本数据。
 */
export function buildDemoPressState(): PressState {
  let state = emptyPressState()
  const apply = (cmd: PressCommand) => {
    const result = applyPressCommand(state, cmd, seedLockOrders)
    if (!result.ok) throw new Error('演练数据构造失败：' + result.error)
    state = result.state
  }
  const t = (iso: string) => iso
  apply({ kind: 'createBatch', txnKey: 'demo-batch-01', code: 'PC-1204-午01', title: '12 月 4 日午班节目卡正背批', shift: '午班', frontLockId: 'LD-F-01', backLockId: 'LD-B-01', at: t('2026-12-04T01:00:00.000Z') })
  // C-101 / P-2001：正反齐全且用版正确，成品（最早齐套，最终中标）。
  apply({ kind: 'registerImpression', txnKey: 'demo-i-01', batchId: state.batches[0].id, shift: '午班', side: 'front', paperNo: 'P-2001', copyNo: 'C-101', lockId: 'LD-F-01', at: '2026-12-04T01:05:00.000Z' })
  apply({ kind: 'registerImpression', txnKey: 'demo-i-02', batchId: state.batches[0].id, shift: '午班', side: 'back', paperNo: 'P-2001', copyNo: 'C-101', lockId: 'LD-B-01', at: '2026-12-04T01:08:00.000Z' })
  // C-102 / P-2002：正面误用旧版 LD-F-02 → 错版报废。
  apply({ kind: 'registerImpression', txnKey: 'demo-i-03', batchId: state.batches[0].id, shift: '午班', side: 'front', paperNo: 'P-2002', copyNo: 'C-102', lockId: 'LD-F-02', at: '2026-12-04T01:12:00.000Z' })
  apply({ kind: 'registerImpression', txnKey: 'demo-i-04', batchId: state.batches[0].id, shift: '午班', side: 'back', paperNo: 'P-2002', copyNo: 'C-102', lockId: 'LD-B-01', at: '2026-12-04T01:15:00.000Z' })
  // C-103 / P-2003：正面已报后人工报废（污损）。
  apply({ kind: 'registerImpression', txnKey: 'demo-i-05', batchId: state.batches[0].id, shift: '午班', side: 'front', paperNo: 'P-2003', copyNo: 'C-103', lockId: 'LD-F-01', at: '2026-12-04T01:20:00.000Z' })
  apply({ kind: 'scrapPaper', txnKey: 'demo-s-01', paperNo: 'P-2003', reason: 'manual', detail: '套印污损，整纸报废', at: '2026-12-04T01:25:00.000Z' })
  // C-103 换纸 P-2004：背面先报也照收，再补正面 → 新纸成品。
  apply({ kind: 'registerImpression', txnKey: 'demo-i-06', batchId: state.batches[0].id, shift: '晚班', side: 'back', paperNo: 'P-2004', copyNo: 'C-103', lockId: 'LD-B-01', at: '2026-12-04T01:30:00.000Z' })
  apply({ kind: 'registerImpression', txnKey: 'demo-i-07', batchId: state.batches[0].id, shift: '午班', side: 'front', paperNo: 'P-2004', copyNo: 'C-103', lockId: 'LD-F-01', at: '2026-12-04T01:33:00.000Z' })
  // P-2003 的背面印次晚到：照常留存，但报废墓碑使其永不复成品。
  apply({ kind: 'registerImpression', txnKey: 'demo-i-08', batchId: state.batches[0].id, shift: '晚班', side: 'back', paperNo: 'P-2003', copyNo: 'C-103', lockId: 'LD-B-01', at: '2026-12-04T01:40:00.000Z' })
  // 两班并报 C-101：晚班另用 P-2005 交出合格两面，齐套更晚 → 重复纸，C-101 仍只一张成品。
  apply({ kind: 'registerImpression', txnKey: 'demo-i-09', batchId: state.batches[0].id, shift: '晚班', side: 'front', paperNo: 'P-2005', copyNo: 'C-101', lockId: 'LD-F-01', at: '2026-12-04T01:45:00.000Z' })
  apply({ kind: 'registerImpression', txnKey: 'demo-i-10', batchId: state.batches[0].id, shift: '晚班', side: 'back', paperNo: 'P-2005', copyNo: 'C-101', lockId: 'LD-B-01', at: '2026-12-04T01:47:00.000Z' })
  // C-104 / P-2006：只报正面，缺背面，在制。
  apply({ kind: 'registerImpression', txnKey: 'demo-i-11', batchId: state.batches[0].id, shift: '午班', side: 'front', paperNo: 'P-2006', copyNo: 'C-104', lockId: 'LD-F-01', at: '2026-12-04T01:50:00.000Z' })
  return state
}
