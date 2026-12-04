<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import {
  SIDE_LABEL,
  seedLockOrders,
  settlePress,
  type LockOrder,
  type PaperSettlement,
  type PressSide,
} from '../../domain/press'
import { exportPressLedger } from '../../core/exports'
import { rowTime } from '../../core/workspace'
import { pressWorkspace, usePress, useWorkspace } from '../../store'
import type { Tone } from '../../core/types'

interface Feedback {
  kind: 'ok' | 'warn' | 'err' | 'info'
  text: string
}

const ws = useWorkspace()
const press = usePress()

const canWrite = computed(() => ws.state.role !== 'reader')

/** 已签发锁版单目录：预置版单 + 本浏览器在锁版单页签发的演算凭证。 */
const catalog = computed<LockOrder[]>(() => {
  const main = ws.state
  const handoffOrders: LockOrder[] = main.handoffs.map(handoff => {
    const run = main.runs.find(item => item.id === handoff.runId)
    return {
      id: 'handoff:' + handoff.runId,
      code: (run?.id ?? handoff.runId).slice(0, 10),
      title: '锁版单（演算签发）· ' + (run?.scenario ?? '配宽演算'),
      side: 'both',
      signer: '复核员',
      signedAt: handoff.at,
      source: 'handoff',
      note: handoff.note,
    }
  })
  return [...seedLockOrders, ...handoffOrders]
})

const ledger = computed(() => settlePress(press.state))

function lockOf(id?: string): LockOrder | undefined {
  return catalog.value.find(order => order.id === id)
}
function lockCode(id?: string): string {
  return lockOf(id)?.code ?? (id ?? '—')
}
function lockTitle(id?: string): string {
  return lockOf(id)?.title ?? id ?? '—'
}

function newTxnKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : 'txn-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}

function suggestBatchCode(): string {
  const d = new Date()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `PC-${mm}${dd}-${String(press.state.batches.length + 1).padStart(2, '0')}`
}

// —— 批次选择 ——
// 首次挂载即落在最近批次（刷新恢复后下拉与实际登记批次一致）。
const chosenBatchId = ref(press.state.batches[press.state.batches.length - 1]?.id ?? '')
const activeBatch = computed(() =>
  press.state.batches.find(batch => batch.id === chosenBatchId.value)
  ?? press.state.batches[press.state.batches.length - 1])

function chooseBatch(id: string) {
  chosenBatchId.value = id
}

// —— ① 定版建批 ——
const batchForm = reactive({
  code: suggestBatchCode(),
  shift: '午班',
  frontLockId: 'LD-F-01',
  backLockId: 'LD-B-01',
})
const batchBusy = ref(false)
const batchMsg = ref<Feedback | null>(null)

async function submitBatch() {
  if (batchBusy.value) return
  batchMsg.value = null
  batchBusy.value = true
  const outcome = await pressWorkspace.dispatch({
    kind: 'createBatch',
    txnKey: newTxnKey(),
    code: batchForm.code,
    title: batchForm.code,
    shift: batchForm.shift,
    frontLockId: batchForm.frontLockId,
    backLockId: batchForm.backLockId,
    at: new Date().toISOString(),
  })
  batchBusy.value = false
  if (!outcome.ok) {
    batchMsg.value = { kind: 'err', text: outcome.message }
    return
  }
  batchMsg.value = { kind: outcome.duplicate ? 'info' : 'ok', text: outcome.message }
  if (outcome.batch) {
    chosenBatchId.value = outcome.batch.id
    batchForm.code = suggestBatchCode()
  }
}

// —— ② 印次登记 ——
const reg = reactive({
  shift: '午班',
  side: 'front' as PressSide,
  paperNo: '',
  copyNo: '',
  lockId: 'LD-F-01',
  txnKey: newTxnKey(),
})
const registerBusy = ref(false)
const registerMsg = ref<Feedback | null>(null)

function designatedLockId(side: PressSide): string | undefined {
  const batch = activeBatch.value
  return side === 'front' ? batch?.frontLockId : batch?.backLockId
}

// 切换印面或批次时，把实际用版带回批次指定版（仍可手工改选其它已签发版来记录错版）。
watch(
  () => [reg.side, activeBatch.value?.id] as const,
  () => {
    const designated = designatedLockId(reg.side)
    if (designated) reg.lockId = designated
  },
  { immediate: true },
)

async function submitRegister() {
  if (registerBusy.value) return
  registerMsg.value = null
  if (!activeBatch.value) {
    registerMsg.value = { kind: 'err', text: '请先在上方定版并建立批次，再按纸号登记印次。' }
    return
  }
  registerBusy.value = true
  const outcome = await pressWorkspace.dispatch({
    kind: 'registerImpression',
    txnKey: reg.txnKey,
    batchId: activeBatch.value.id,
    shift: reg.shift,
    side: reg.side,
    paperNo: reg.paperNo,
    copyNo: reg.copyNo,
    lockId: reg.lockId,
    at: new Date().toISOString(),
  })
  registerBusy.value = false
  if (!outcome.ok) {
    // 校验类失败不产生事务；保留同一 txnKey 与表单内容，修正后重试仍是同一笔。
    registerMsg.value = { kind: 'err', text: outcome.message }
    return
  }
  const wrongPlate = outcome.record ? outcome.record.lockId !== designatedLockId(outcome.record.side) : false
  registerMsg.value = {
    kind: outcome.duplicate ? 'info' : wrongPlate ? 'warn' : 'ok',
    text: outcome.message,
  }
  // 成功后开启下一笔事务；保留纸号/份号，自动翻到另一面，方便同纸连登。
  reg.txnKey = newTxnKey()
  reg.side = reg.side === 'front' ? 'back' : 'front'
}

// —— ③ 报废 / 换纸 ——
const scrapForm = reactive({ paperNo: '', copyNo: '', detail: '' })
const scrapBusy = ref(false)
const scrapMsg = ref<Feedback | null>(null)
const confirmPaper = ref<string | null>(null)

async function submitScrap() {
  if (scrapBusy.value) return
  scrapMsg.value = null
  scrapBusy.value = true
  const outcome = await pressWorkspace.dispatch({
    kind: 'scrapPaper',
    txnKey: newTxnKey(),
    paperNo: scrapForm.paperNo,
    copyNo: scrapForm.copyNo || undefined,
    reason: 'manual',
    detail: scrapForm.detail || undefined,
    at: new Date().toISOString(),
  })
  scrapBusy.value = false
  if (!outcome.ok) {
    scrapMsg.value = { kind: 'err', text: outcome.message }
    return
  }
  scrapMsg.value = { kind: outcome.duplicate ? 'info' : 'ok', text: outcome.message }
  scrapForm.paperNo = ''
  scrapForm.copyNo = ''
  scrapForm.detail = ''
}

async function quickScrap(paper: PaperSettlement) {
  const outcome = await pressWorkspace.dispatch({
    kind: 'scrapPaper',
    txnKey: newTxnKey(),
    paperNo: paper.paperNo,
    copyNo: paper.copyNo,
    batchId: paper.batchId,
    reason: 'manual',
    at: new Date().toISOString(),
  })
  confirmPaper.value = null
  scrapMsg.value = outcome.ok
    ? { kind: outcome.duplicate ? 'info' : 'ok', text: outcome.message }
    : { kind: 'err', text: outcome.message }
}

function fillScrapFromPaper(paper: PaperSettlement) {
  scrapForm.paperNo = paper.paperNo
  scrapForm.copyNo = paper.copyNo
  scrapMsg.value = null
  document.getElementById('press-scrap-panel')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

// —— 台账维护 / 导出 ——
const maintainAsk = ref<'' | 'demo' | 'clear'>('')
const maintainMsg = ref('')
function applyMaintain(kind: 'demo' | 'clear') {
  const error = kind === 'demo' ? pressWorkspace.loadDemo() : pressWorkspace.clear()
  maintainAsk.value = ''
  if (error) {
    maintainMsg.value = error
    return
  }
  maintainMsg.value = kind === 'demo'
    ? '已载入演练台账：覆盖背面先报、错版报废、换纸补同号、晚到记录与两班并报。'
    : '印次台账已清空，预置已签发锁版单仍可用于定版。'
  chosenBatchId.value = pressWorkspace.state().batches[0]?.id ?? ''
}

function doExport() {
  exportPressLedger(press.state, ledger.value)
}

// —— 展示映射 ——
function paperPill(status: PaperSettlement['status']): { tone: Tone; label: string } {
  switch (status) {
    case 'finished': return { tone: 'good', label: '成品' }
    case 'duplicate': return { tone: 'warn', label: '重复超交' }
    case 'wrong-plate': return { tone: 'warn', label: '错版报废' }
    case 'scrapped': return { tone: 'warn', label: '已报废' }
    case 'incomplete': return { tone: 'neutral', label: '缺面在制' }
    default: return { tone: 'neutral', label: '合格' }
  }
}

function copyPill(status: string): { tone: Tone; label: string } {
  switch (status) {
    case 'finished': return { tone: 'good', label: '成品一份' }
    case 'replacing': return { tone: 'warn', label: '报废补纸中' }
    case 'scrapped': return { tone: 'warn', label: '整份报废待补' }
    default: return { tone: 'neutral', label: '未齐套' }
  }
}

function feedbackClass(kind: Feedback['kind']): string {
  return 'press-fb press-fb-' + kind
}

const paperOptions = computed(() => ledger.value.papers.map(paper => paper.paperNo))
const hasData = computed(() => press.state.batches.length > 0 || press.state.impressions.length > 0 || press.state.scraps.length > 0)
const handoffCount = computed(() => ws.state.handoffs.length)
</script>

<template>
  <div class="press-board" data-testid="press-board">
    <dl class="metrics press-metrics" aria-label="印次台账汇总">
      <div class="metric" data-testid="metric-finished"><dt>成品份号</dt><dd><strong>{{ ledger.finishedCopies }}</strong><small>同一份号至多一张成品</small></dd></div>
      <div class="metric" data-testid="metric-impressions"><dt>印次记录</dt><dd><strong>{{ ledger.impressionCount }}</strong><small>幂等事务去重后</small></dd></div>
      <div class="metric" data-testid="metric-scrapped"><dt>报废纸</dt><dd><strong>{{ ledger.excludedPapers }}</strong><small>人工 {{ ledger.manualScrapPapers }} · 错版 {{ ledger.wrongPlatePapers }}</small></dd></div>
      <div class="metric" data-testid="metric-incomplete"><dt>缺面在制</dt><dd><strong>{{ ledger.incompletePapers }}</strong><small>只报到正面或背面</small></dd></div>
      <div class="metric" data-testid="metric-duplicate"><dt>重复超交</dt><dd><strong>{{ ledger.duplicatePapers }}</strong><small>两班并报未中选纸</small></dd></div>
      <div class="metric" data-testid="metric-batches"><dt>印刷批次</dt><dd><strong>{{ ledger.batchCount }}</strong><small>已签发锁版单 {{ catalog.length }} 张</small></dd></div>
    </dl>

    <section class="panel press-rules" aria-label="计数规则">
      <h2>锁版与成品判定规则</h2>
      <ol>
        <li>每批开印前定好正面、背面各用哪张<strong>已签发锁版单</strong>，首笔印次后版单冻结，<strong>中途不换版</strong>。</li>
        <li>在本页按<strong>纸号</strong>登记印次；正面、背面到达顺序不限，<strong>背面先报也照收</strong>。</li>
        <li>每笔登记带事务幂等键；中断刷新后恢复已存印次，<strong>重试同一笔不重复计数</strong>。</li>
        <li>同一张纸两面都用本批指定版才算<strong>成品</strong>；任一印次用错版，该纸<strong>报废</strong>。</li>
        <li>报废纸按纸号立墓碑，可<strong>换纸补同一份号</strong>；晚到的印次记录不能让废纸重新计入成品。</li>
        <li>两班同时提交时，<strong>同一份号只能有一张成品</strong>；未中选的合格纸记为重复超交并留痕。</li>
      </ol>
      <p v-if="handoffCount" class="press-catalog-note">本浏览器另有 {{ handoffCount }} 张在「版台锁版单」页签发的演算锁版单，已并入下方版单选项。</p>
    </section>

    <!-- ① 批次定版 -->
    <section class="panel" data-testid="batch-panel">
      <div class="actions press-section-head">
        <h2>① 批次定版：正反面各选一张已签发锁版单</h2>
        <StatusPill :tone="activeBatch ? (activeBatch.sealedAt ? 'good' : 'neutral') : 'neutral'">
          {{ activeBatch ? (activeBatch.sealedAt ? '当前批已开印 · 版已冻结' : '当前批待开印 · 已定版') : '尚未建批' }}
        </StatusPill>
      </div>

      <div v-if="press.state.batches.length" class="press-batch-cards">
        <article v-for="batch in press.state.batches" :key="batch.id" class="press-batch-card"
          :class="{ active: activeBatch?.id === batch.id }" :data-testid="'batch-card-' + batch.code">
          <div class="press-batch-title">
            <strong>{{ batch.code }}</strong>
            <StatusPill :tone="batch.sealedAt ? 'good' : 'neutral'">{{ batch.sealedAt ? '已开印 · 不换版' : '待开印' }}</StatusPill>
            <span class="muted">{{ batch.shift }} · {{ rowTime(batch.createdAt) }}</span>
          </div>
          <div class="press-plate-pair">
            <div class="press-plate-row"><span class="press-side-tag front">正面</span>
              <span><b>{{ lockCode(batch.frontLockId) }}</b> {{ lockTitle(batch.frontLockId) }}</span></div>
            <div class="press-plate-row"><span class="press-side-tag back">背面</span>
              <span><b>{{ lockCode(batch.backLockId) }}</b> {{ lockTitle(batch.backLockId) }}</span></div>
          </div>
          <div class="actions">
            <AppButton class="small-button" :disabled="!canWrite" @click="chooseBatch(batch.id)">选为登记批次</AppButton>
            <small v-if="batch.sealedAt" class="muted">首笔印次于 {{ rowTime(batch.sealedAt) }} 登记，版单不可更改。</small>
          </div>
        </article>
      </div>
      <div v-else class="empty">还没有批次。请先选择两张已签发锁版单完成定版，再按纸号登记印次。</div>

      <form class="form-grid compact press-batch-form" data-testid="batch-form" @submit.prevent="submitBatch">
        <fieldset :disabled="!canWrite" class="press-fieldset">
          <label class="field"><span>批次号</span>
            <input v-model="batchForm.code" name="batchCode" data-testid="batch-code" placeholder="如 PC-1204-午01" required />
          </label>
          <label class="field"><span>定版班次</span>
            <select v-model="batchForm.shift" name="batchShift" data-testid="batch-shift">
              <option>午班</option><option>晚班</option>
            </select>
          </label>
          <label class="field"><span>正面指定锁版单（已签发）</span>
            <select v-model="batchForm.frontLockId" name="frontLock" data-testid="front-lock">
              <option v-for="order in catalog" :key="order.id" :value="order.id">{{ order.code }}｜{{ order.title }}（{{ order.side === 'front' ? '正面适用' : order.side === 'back' ? '背面版' : '两面通用' }}）</option>
            </select>
          </label>
          <label class="field"><span>背面指定锁版单（已签发）</span>
            <select v-model="batchForm.backLockId" name="backLock" data-testid="back-lock">
              <option v-for="order in catalog" :key="order.id" :value="order.id">{{ order.code }}｜{{ order.title }}（{{ order.side === 'back' ? '背面适用' : order.side === 'front' ? '正面版' : '两面通用' }}）</option>
            </select>
          </label>
        </fieldset>
        <div class="actions form-wide press-form-actions">
          <AppButton primary type="submit" data-testid="batch-submit" :disabled="!canWrite || batchBusy">
            {{ batchBusy ? '定版中…' : '定版并建立批次' }}
          </AppButton>
          <p v-if="batchMsg" :class="feedbackClass(batchMsg.kind)" role="status">{{ batchMsg.text }}</p>
          <p v-if="!canWrite" class="muted">访客身份仅可查看台账；切换为录入员或复核员后可定版登记。</p>
        </div>
      </form>
    </section>

    <!-- ② 印次登记 -->
    <section class="panel" data-testid="register-panel">
      <div class="actions press-section-head">
        <h2>② 按纸号登记印次</h2>
        <StatusPill tone="neutral">背面先报也照收</StatusPill>
      </div>
      <p class="press-hint">同一纸号的正面、背面可分两次、按任意到达顺序登记；实际用版默认带出本批指定版，若现场误用其它已签发版，照实选择后该纸会被判错版报废。</p>
      <form class="form-grid compact" data-testid="register-form" @submit.prevent="submitRegister">
        <fieldset :disabled="!canWrite" class="press-fieldset">
          <label class="field form-wide"><span>登记到批次</span>
            <select v-model="chosenBatchId" name="registerBatch" data-testid="register-batch">
              <option v-for="batch in press.state.batches" :key="batch.id" :value="batch.id">{{ batch.code }}（{{ batch.shift }}）</option>
            </select>
          </label>
          <label class="field"><span>提交班次</span>
            <select v-model="reg.shift" name="registerShift" data-testid="register-shift">
              <option>午班</option><option>晚班</option>
            </select>
          </label>
          <div class="field"><span>印面</span>
            <div class="press-side-switch" role="radiogroup" aria-label="印面">
              <label :class="{ active: reg.side === 'front' }">
                <input v-model="reg.side" type="radio" value="front" name="side" data-testid="side-front" />正面
              </label>
              <label :class="{ active: reg.side === 'back' }">
                <input v-model="reg.side" type="radio" value="back" name="side" data-testid="side-back" />背面
              </label>
            </div>
          </div>
          <label class="field"><span>纸号<small>物理纸编号</small></span>
            <input v-model="reg.paperNo" name="paperNo" data-testid="paper-no" placeholder="如 P-1001" list="press-paper-options" required />
            <datalist id="press-paper-options">
              <option v-for="paper in paperOptions" :key="paper" :value="paper" />
            </datalist>
          </label>
          <label class="field"><span>份号<small>节目卡编号，换纸补同号</small></span>
            <input v-model="reg.copyNo" name="copyNo" data-testid="copy-no" placeholder="如 C-001" required />
          </label>
          <label class="field form-wide"><span>本笔实际使用的锁版单</span>
            <select v-model="reg.lockId" name="actualLock" data-testid="actual-lock">
              <option v-for="order in catalog" :key="order.id" :value="order.id">
                {{ order.code }}｜{{ order.title }}{{ order.id === designatedLockId(reg.side) ? '（本批指定）' : '' }}
              </option>
            </select>
            <small class="press-designated-hint">本批{{ SIDE_LABEL[reg.side] }}指定版：{{ lockCode(designatedLockId(reg.side)) }} {{ lockTitle(designatedLockId(reg.side)) }}</small>
          </label>
        </fieldset>
        <div class="actions form-wide press-form-actions">
          <AppButton primary type="submit" data-testid="register-submit" :disabled="!canWrite || registerBusy || !activeBatch">
            {{ registerBusy ? '登记中…' : '登记印次' }}
          </AppButton>
          <p v-if="registerMsg" :class="feedbackClass(registerMsg.kind)" role="status" data-testid="register-feedback">{{ registerMsg.text }}</p>
        </div>
      </form>
    </section>

    <!-- 份号成品台账 -->
    <section class="panel" data-testid="copy-ledger">
      <div class="actions press-section-head"><h2>③ 份号成品台账（两班并报裁决）</h2>
        <AppButton class="small-button" :disabled="!hasData || ws.state.role === 'reader'" data-testid="export-ledger" @click="doExport">导出印次台账 JSON</AppButton>
      </div>
      <div v-if="!ledger.copies.length" class="empty">暂无份号记录。登记印次后，这里按份号汇总成品、补纸与并报结果。</div>
      <div v-else class="table-scroll">
        <table aria-label="份号成品台账" data-testid="copy-table">
          <thead><tr>
            <th scope="col">份号</th><th scope="col">成品纸号</th><th scope="col">涉及纸号</th>
            <th scope="col">裁决状态</th><th scope="col">说明</th>
          </tr></thead>
          <tbody>
            <tr v-for="copy in ledger.copies" :key="copy.copyNo" :data-testid="'copy-row-' + copy.copyNo">
              <th scope="row">{{ copy.copyNo }}</th>
              <td><strong v-if="copy.winnerPaperNo" class="press-winner">{{ copy.winnerPaperNo }}</strong><span v-else class="muted">—</span></td>
              <td>{{ copy.papers.map(paper => paper.paperNo).join('、') }}</td>
              <td><StatusPill :tone="copyPill(copy.status).tone" :data-testid="'copy-status-' + copy.copyNo">{{ copyPill(copy.status).label }}</StatusPill></td>
              <td class="press-cell-note">
                <span v-if="copy.status === 'finished'">该份号仅 {{ copy.winnerPaperNo }} 一张成品；其余合格纸记重复超交。</span>
                <span v-else-if="copy.status === 'replacing'">废纸已报废，等待新纸补齐同一份号。</span>
                <span v-else-if="copy.status === 'scrapped'">关联纸均已报废或错版，需换纸补同号。</span>
                <span v-else>印次尚未齐套，等待另一面或后续班次记录。</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 纸号台账 -->
    <section class="panel" data-testid="paper-ledger" id="press-scrap-panel">
      <div class="actions press-section-head"><h2>④ 纸号台账（正反面用版核对与报废）</h2></div>
      <div v-if="!ledger.papers.length" class="empty">暂无纸号。按纸号登记的每一笔印次都会汇总到这里。</div>
      <div v-else class="table-scroll">
        <table aria-label="纸号台账" data-testid="paper-table">
          <thead><tr>
            <th scope="col">纸号</th><th scope="col">份号</th><th scope="col">批次 / 班次</th>
            <th scope="col">正面用版</th><th scope="col">背面用版</th><th scope="col">纸状态</th><th scope="col">操作</th>
          </tr></thead>
          <tbody>
            <tr v-for="paper in ledger.papers" :key="paper.paperNo" :class="{ 'press-row-scrapped': paper.excluded }" :data-testid="'paper-row-' + paper.paperNo">
              <th scope="row">{{ paper.paperNo }}</th>
              <td>{{ paper.copyNo }}</td>
              <td><small>{{ lockCode(paper.batchId ? press.state.batches.find(b => b.id === paper.batchId)?.code : undefined) }}<br />{{ paper.shifts.join('、') || '—' }}</small></td>
              <td>
                <div v-if="!paper.front.records.length" class="press-side-cell"><span class="press-miss">未报</span></div>
                <div v-else class="press-side-cell">
                  <span v-for="rec in paper.front.records" :key="rec.id" class="press-imp" :class="rec.lockId === paper.front.designatedLockId ? 'ok' : 'bad'"
                    :title="`${rowTime(rec.at)} · ${rec.shift} · 事务 ${rec.txnKey.slice(0, 8)}`">
                    {{ lockCode(rec.lockId) }} #{{ rec.seq }} {{ rec.lockId === paper.front.designatedLockId ? '✓指定' : '✗错版' }}
                  </span>
                </div>
              </td>
              <td>
                <div v-if="!paper.back.records.length" class="press-side-cell"><span class="press-miss">未报</span></div>
                <div v-else class="press-side-cell">
                  <span v-for="rec in paper.back.records" :key="rec.id" class="press-imp" :class="rec.lockId === paper.back.designatedLockId ? 'ok' : 'bad'"
                    :title="`${rowTime(rec.at)} · ${rec.shift} · 事务 ${rec.txnKey.slice(0, 8)}`">
                    {{ lockCode(rec.lockId) }} #{{ rec.seq }} {{ rec.lockId === paper.back.designatedLockId ? '✓指定' : '✗错版' }}
                  </span>
                </div>
              </td>
              <td><StatusPill :tone="paperPill(paper.status).tone" :data-testid="'paper-status-' + paper.paperNo">{{ paperPill(paper.status).label }}</StatusPill>
                <small v-if="paper.explicitScrap" class="press-scrap-reason">{{ paper.explicitScrap.reason === 'wrong-plate' ? '错版' : '人工报废' }}{{ paper.explicitScrap.detail ? '：' + paper.explicitScrap.detail : '' }}</small>
              </td>
              <td>
                <div v-if="confirmPaper === paper.paperNo" class="press-confirm">
                  <span>确认报废该纸？</span>
                  <AppButton class="small-button" :disabled="!canWrite" :data-testid="'scrap-confirm-' + paper.paperNo" @click="quickScrap(paper)">确认报废</AppButton>
                  <AppButton class="small-button" @click="confirmPaper = null">取消</AppButton>
                </div>
                <div v-else class="actions">
                  <AppButton class="small-button" :disabled="!canWrite || paper.excluded" :data-testid="'scrap-btn-' + paper.paperNo" @click="confirmPaper = paper.paperNo">报废</AppButton>
                  <AppButton class="small-button" @click="fillScrapFromPaper(paper)">补纸登记</AppButton>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <form class="form-grid compact press-scrap-form" data-testid="scrap-form" @submit.prevent="submitScrap">
        <fieldset :disabled="!canWrite" class="press-fieldset">
          <label class="field"><span>报废纸号</span>
            <input v-model="scrapForm.paperNo" name="scrapPaperNo" data-testid="scrap-paper-no" list="press-paper-options" placeholder="如 P-2003" required />
          </label>
          <label class="field"><span>同份号（可留空，按纸号自动带出）</span>
            <input v-model="scrapForm.copyNo" name="scrapCopyNo" data-testid="scrap-copy-no" placeholder="如 C-103" />
          </label>
          <label class="field form-wide"><span>报废原因 / 备注</span>
            <input v-model="scrapForm.detail" name="scrapDetail" data-testid="scrap-detail" placeholder="如套印污损、纸张褶皱" />
          </label>
        </fieldset>
        <div class="actions form-wide press-form-actions">
          <AppButton type="submit" :disabled="!canWrite || scrapBusy" data-testid="scrap-submit">{{ scrapBusy ? '处理中…' : '登记报废（立墓碑）' }}</AppButton>
          <p v-if="scrapMsg" :class="feedbackClass(scrapMsg.kind)" role="status" data-testid="scrap-feedback">{{ scrapMsg.text }}</p>
        </div>
      </form>
    </section>

    <!-- 印次流水 -->
    <section class="panel" data-testid="flow-panel">
      <div class="actions press-section-head"><h2>⑤ 印次流水（恢复与审计）</h2><small class="muted">刷新页面后自动恢复；悬停用版标记可看时间、班次与事务键。</small></div>
      <div v-if="!press.state.impressions.length" class="empty">暂无印次流水。</div>
      <div v-else class="table-scroll press-flow-scroll">
        <table aria-label="印次流水" data-testid="flow-table">
          <thead><tr>
            <th scope="col">印次#</th><th scope="col">登记时间</th><th scope="col">提交班次</th><th scope="col">批次</th>
            <th scope="col">纸号</th><th scope="col">份号</th><th scope="col">印面</th><th scope="col">实际锁版单</th><th scope="col">事务键</th>
          </tr></thead>
          <tbody>
            <tr v-for="rec in [...press.state.impressions].reverse()" :key="rec.id" :data-testid="'flow-row-' + rec.seq">
              <td>{{ rec.seq }}</td>
              <td><small>{{ rowTime(rec.at) }}</small></td>
              <td>{{ rec.shift }}</td>
              <td><small>{{ press.state.batches.find(b => b.id === rec.batchId)?.code ?? rec.batchId.slice(0, 8) }}</small></td>
              <th scope="row">{{ rec.paperNo }}</th>
              <td>{{ rec.copyNo }}</td>
              <td><span class="press-side-tag" :class="rec.side">{{ SIDE_LABEL[rec.side] }}</span></td>
              <td>{{ lockCode(rec.lockId) }} {{ rec.lockId === designatedLockId(rec.side) ? '· 指定版' : '· <b class="press-bad-text">非指定版</b>' }}</td>
              <td><small class="press-txn-key" :title="rec.txnKey">{{ rec.txnKey.slice(0, 8) }}</small></td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 台账维护 -->
    <section class="panel press-maintain" data-testid="maintain-panel">
      <div class="actions">
        <h2>演练与维护</h2>
        <AppButton class="small-button" data-testid="load-demo" @click="maintainAsk = 'demo'">载入演练台账</AppButton>
        <AppButton class="small-button" data-testid="clear-ledger" @click="maintainAsk = 'clear'">清空印次台账</AppButton>
      </div>
      <div v-if="maintainAsk" class="press-confirm-bar" role="dialog" aria-label="确认操作">
        <span>{{ maintainAsk === 'demo' ? '载入演练台账会覆盖当前全部批次、印次与报废记录，确认继续？' : '清空将删除当前全部印次台账（预置锁版单保留），确认继续？' }}</span>
        <AppButton class="small-button primary" data-testid="maintain-confirm" @click="applyMaintain(maintainAsk)">{{ maintainAsk === 'demo' ? '确认载入' : '确认清空' }}</AppButton>
        <AppButton class="small-button" @click="maintainAsk = ''">取消</AppButton>
      </div>
      <p v-if="maintainMsg" class="press-fb press-fb-info" role="status">{{ maintainMsg }}</p>
    </section>
  </div>
</template>
