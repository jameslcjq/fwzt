<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import { isRecord } from '../api'
import { confirmAction } from '../dialog'
import ToastNotice from '../ToastNotice.vue'
import ReimburseReportModal from './ReimburseReportModal.vue'
import {
  formatCurrency,
  handleReimburseError,
  reimburseDownload,
  reimburseRequest,
  reimburseUpload,
  type BatchSummaryItem,
  type ReimburseInvoiceItem,
  type ReimbursePackage,
} from './reimburse-api'

const props = defineProps<{
  schoolUid: string
  roles: string[]
  readOnly?: boolean
}>()

const emit = defineEmits<{ expired: [] }>()

const isLedger = computed(
  () =>
    props.roles.includes('school_ledger') ||
    props.roles.includes('school_invoice') ||
    props.roles.includes('school_travel'),
)
const canWrite = computed(() => !props.readOnly && isLedger.value)
const batches = ref<BatchSummaryItem[]>([])
const selectedBatchNo = ref('')
const checkedBatchNos = ref<string[]>([])
const activeReport = ref<ReimbursePackage | null>(null)
const archivedInvoices = ref<ReimburseInvoiceItem[]>([])

const currentYear = String(new Date().getFullYear())
const yearOptions = computed(() => {
  const base = Number(currentYear)
  const list: string[] = []
  for (let y = base + 1; y >= base - 5; y -= 1) list.push(String(y))
  return list
})
const monthOptions = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12']

const filter = reactive({ year: currentYear, monthOnly: '', keyword: '' })
const overviewSubTab = ref<'batches' | 'invoices'>('batches')
const templateInputRef = ref<HTMLInputElement | null>(null)
const templateInfo = reactive<{ configured: boolean; fileName?: string; sheetName?: string }>({ configured: false })
const busy = ref(false)
const error = ref('')
const notice = ref('')

const reportModalOpen = ref(false)
const reportInitialTab = ref<'detail' | 'voucher' | 'import'>('detail')
const modalPackage = ref<ReimbursePackage | null>(null)
const multiVoucherPackages = ref<ReimbursePackage[]>([])

const attachmentPreview = reactive({
  open: false,
  uid: '',
  title: '',
  mimeType: '' as string | null,
  fileName: '' as string | null,
})

const selectedBatchMeta = computed(() => batches.value.find(b => b.batchNo === selectedBatchNo.value) ?? null)
const allBatchTotal = computed(() => batches.value.reduce((sum, b) => sum + Number(b.totalAmount || 0), 0))
const allChecked = computed(() => batches.value.length > 0 && batches.value.every(b => checkedBatchNos.value.includes(b.batchNo)))
const scopeLabel = computed(() => {
  if (!filter.year) return '全部年度'
  if (!filter.monthOnly) return `${filter.year}年全年`
  return `${filter.year}年${Number(filter.monthOnly)}月`
})

function canRevertBatch(batch: BatchSummaryItem | null): boolean {
  if (!batch || !canWrite.value) return false
  if (props.roles.includes('school_ledger')) return true
  if (batch.sourceKind === 'invoice') return props.roles.includes('school_invoice')
  return props.roles.includes('school_travel')
}

function attachmentUrl(uid: string): string {
  return `/api/schools/${encodeURIComponent(props.schoolUid)}/reimbursement/invoices/${encodeURIComponent(uid)}/file`
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await action()
  } catch (failure) {
    error.value = handleReimburseError(failure, () => emit('expired'))
  } finally {
    busy.value = false
  }
}

async function loadBatchesAndDetail() {
  const qs = new URLSearchParams()
  if (filter.year && filter.monthOnly) {
    qs.set('month', `${filter.year}-${filter.monthOnly}`)
  } else if (filter.year) {
    qs.set('year', filter.year)
  }
  if (filter.keyword.trim()) qs.set('q', filter.keyword.trim())
  const suffix = qs.toString() ? `?${qs.toString()}` : ''

  const [batchRes, invRes] = await Promise.all([
    reimburseRequest(props.schoolUid, `batches${suffix}`),
    reimburseRequest(props.schoolUid, `invoices?status=archived${qs.toString() ? `&${qs.toString()}` : ''}`),
  ])

  if (isRecord(batchRes) && Array.isArray(batchRes.items)) {
    batches.value = batchRes.items as BatchSummaryItem[]
    const validNos = new Set(batches.value.map(b => b.batchNo))
    checkedBatchNos.value = checkedBatchNos.value.filter(no => validNos.has(no))
    if (selectedBatchNo.value && !validNos.has(selectedBatchNo.value)) {
      selectedBatchNo.value = ''
    }
  }
  if (isRecord(invRes) && Array.isArray(invRes.items)) {
    archivedInvoices.value = invRes.items as ReimburseInvoiceItem[]
  }

  if (selectedBatchNo.value) {
    activeReport.value = (await reimburseRequest(
      props.schoolUid,
      `batches/${encodeURIComponent(selectedBatchNo.value)}`,
    )) as ReimbursePackage
  } else {
    activeReport.value = null
  }
}

function selectBatch(batchNo: string) {
  selectedBatchNo.value = batchNo
  if (!batchNo) {
    activeReport.value = null
    return
  }
  void run(async () => {
    activeReport.value = (await reimburseRequest(
      props.schoolUid,
      `batches/${encodeURIComponent(batchNo)}`,
    )) as ReimbursePackage
  })
}

function toggleCheckBatch(batchNo: string, checked: boolean) {
  if (checked) {
    if (!checkedBatchNos.value.includes(batchNo)) checkedBatchNos.value = [...checkedBatchNos.value, batchNo]
  } else {
    checkedBatchNos.value = checkedBatchNos.value.filter(no => no !== batchNo)
  }
}

function toggleAllBatches(checked: boolean) {
  checkedBatchNos.value = checked ? batches.value.map(b => b.batchNo) : []
}

function openBatchReportModal(tab: 'detail' | 'voucher' | 'import' = 'detail') {
  if (!activeReport.value) return
  multiVoucherPackages.value = []
  modalPackage.value = activeReport.value
  reportInitialTab.value = tab
  reportModalOpen.value = true
}

function openAnyBatchReportModal(batchNo: string, tab: 'detail' | 'voucher' | 'import' = 'detail') {
  void run(async () => {
    const pkg = (await reimburseRequest(
      props.schoolUid,
      `batches/${encodeURIComponent(batchNo)}`,
    )) as ReimbursePackage
    multiVoucherPackages.value = []
    modalPackage.value = pkg
    reportInitialTab.value = tab
    reportModalOpen.value = true
  })
}

function openContinuousVoucherPrint() {
  if (checkedBatchNos.value.length < 1) return
  void run(async () => {
    const ordered = batches.value
      .filter(b => checkedBatchNos.value.includes(b.batchNo))
      .map(b => b.batchNo)
    const reports = (await Promise.all(
      ordered.map(no => reimburseRequest(props.schoolUid, `batches/${encodeURIComponent(no)}`)),
    )) as ReimbursePackage[]
    if (!reports.length) return
    modalPackage.value = reports[0]
    multiVoucherPackages.value = reports
    reportInitialTab.value = 'voucher'
    reportModalOpen.value = true
  })
}

function downloadBatchXlsx(batchNo: string) {
  void run(async () => {
    await reimburseDownload(
      props.schoolUid,
      `batches/${encodeURIComponent(batchNo)}/import-xlsx`,
      `报账导入_${batchNo}.xlsx`,
    )
  })
}

async function revertBatchItem(batch: BatchSummaryItem | null) {
  if (!batch) return
  const kindLabel = batch.sourceKind === 'travel' ? '差旅登记' : '发票'
  const ok = await confirmAction({
    title: `撤销报账批次 ${batch.batchNo}？`,
    message: `撤销后，该批次内的 ${batch.count} 笔${kindLabel}（合计 ${formatCurrency(batch.totalAmount)}）将全部退回待报账状态，可修改后重新生成新批次。`,
    confirm: '确认撤销批次',
    danger: true,
  })
  if (!ok) return
  void run(async () => {
    const res = (await reimburseRequest(
      props.schoolUid,
      `batches/${encodeURIComponent(batch.batchNo)}/revert`,
      { method: 'POST', body: {} },
    )) as { revertedCount: number }
    notice.value = `已撤销批次 ${batch.batchNo}（共恢复 ${res.revertedCount} 笔单据至待报状态）。`
    if (selectedBatchNo.value === batch.batchNo) selectedBatchNo.value = ''
    await loadBatchesAndDetail()
  })
}

async function revertCurrentBatch() {
  await revertBatchItem(selectedBatchMeta.value)
}

function previewArchivedInvoiceAttachment(uid: string) {
  const found = archivedInvoices.value.find(i => i.uid === uid)
  if (!found || !found.has_attachment) return
  attachmentPreview.uid = found.uid
  attachmentPreview.title = `#${found.seq_no} ${found.actual_payee}（${found.invoice_no || '无票号'}）`
  attachmentPreview.mimeType = found.file_mime_type
  attachmentPreview.fileName = found.file_name
  attachmentPreview.open = true
}

function onYearChange() {
  if (!filter.year) filter.monthOnly = ''
  selectedBatchNo.value = ''
  void run(loadBatchesAndDetail)
}

function resetFilters() {
  filter.year = currentYear
  filter.monthOnly = ''
  filter.keyword = ''
  selectedBatchNo.value = ''
  void run(loadBatchesAndDetail)
}

async function loadTemplateInfo() {
  try {
    const res = await reimburseRequest(props.schoolUid, 'import-template')
    if (isRecord(res)) {
      templateInfo.configured = Boolean(res.configured)
      templateInfo.fileName = typeof res.fileName === 'string' ? res.fileName : undefined
      templateInfo.sheetName = typeof res.sheetName === 'string' ? res.sheetName : undefined
    }
  } catch {
    // non-fatal
  }
}

function triggerTemplateUpload() {
  templateInputRef.value?.click()
}

function onTemplateFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  void run(async () => {
    const res = (await reimburseUpload(props.schoolUid, 'import-template', [file])) as {
      fileName?: string
      sheetName?: string
    }
    templateInfo.configured = true
    templateInfo.fileName = res.fileName || file.name
    templateInfo.sheetName = res.sheetName
    notice.value = `已保存官方导入模板「${templateInfo.fileName}」，以后每次下载导入用表都会直接在该模板中填入数据。`
  })
}

async function clearCustomTemplate() {
  const ok = await confirmAction({
    title: '恢复使用系统默认导入表？',
    message: '清除已上传的官方模板后，将改回由系统自动生成 13 列标准导入表。',
    confirm: '恢复默认',
    danger: true,
  })
  if (!ok) return
  void run(async () => {
    await reimburseRequest(props.schoolUid, 'import-template', { method: 'DELETE' })
    templateInfo.configured = false
    templateInfo.fileName = undefined
    templateInfo.sheetName = undefined
    notice.value = '已恢复系统默认导入表格式。'
  })
}

onMounted(() => {
  void loadTemplateInfo()
  void run(loadBatchesAndDetail)
})
</script>

<template>
  <section class="rb-archived-page" aria-label="已报发票与报账批次">
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />

    <div class="rb-filter-bar">
      <div class="rb-filter-inputs">
        <div class="ui-field">
          <label for="rb-arch-year">报账年度</label>
          <select id="rb-arch-year" v-model="filter.year" class="rb-month-input" @change="onYearChange">
            <option value="">全部年度</option>
            <option v-for="y in yearOptions" :key="y" :value="y">{{ y }} 年</option>
          </select>
        </div>
        <div class="ui-field">
          <label for="rb-arch-month">月份范围</label>
          <select
            id="rb-arch-month"
            v-model="filter.monthOnly"
            class="rb-month-input"
            :disabled="!filter.year"
            @change="() => { selectedBatchNo = ''; run(loadBatchesAndDetail) }"
          >
            <option value="">全年（全部月份）</option>
            <option v-for="m in monthOptions" :key="m" :value="m">{{ Number(m) }} 月</option>
          </select>
        </div>
        <div class="ui-field">
          <label for="rb-arch-kw">批次号 / 收款人 / 发票号</label>
          <ElInput id="rb-arch-kw" v-model="filter.keyword" clearable placeholder="输入关键字" style="width: 240px" @keyup.enter="run(loadBatchesAndDetail)" />
        </div>
        <ElButton type="primary" :disabled="busy" @click="run(loadBatchesAndDetail)">查询</ElButton>
        <ElButton :disabled="busy" @click="resetFilters">重置为今年全年</ElButton>
      </div>

      <div class="rb-filter-right">
        <div v-if="canWrite" class="rb-tpl-control">
          <input
            ref="templateInputRef"
            type="file"
            accept=".xlsx"
            hidden
            @change="onTemplateFileChange"
          >
          <span v-if="templateInfo.configured" class="rb-tpl-badge" :title="templateInfo.fileName">
            已用官方模板：{{ templateInfo.fileName }}
          </span>
          <ElButton size="small" :disabled="busy" @click="triggerTemplateUpload">
            {{ templateInfo.configured ? '更换官方导入模板' : '上传官方导入模板 (.xlsx)' }}
          </ElButton>
          <ElButton v-if="templateInfo.configured" size="small" link type="danger" :disabled="busy" @click="clearCustomTemplate">
            恢复默认
          </ElButton>
        </div>

        <div v-if="canWrite && checkedBatchNos.length > 0" class="rb-multi-print">
          <span>已勾选 <b>{{ checkedBatchNos.length }}</b> 个批次</span>
          <ElButton type="primary" plain :disabled="busy" @click="openContinuousVoucherPrint">
            连打报销凭证（A4白纸一页双联 / 套打连打）
          </ElButton>
        </div>
      </div>
    </div>

    <div class="rb-workbench">
      <!-- Left Batch List -->
      <aside class="rb-batch-sidebar">
        <div class="rb-sidebar-head">
          <span>{{ scopeLabel }}批次</span>
          <span class="rb-badge">{{ batches.length }} 批</span>
        </div>

        <button
          type="button"
          class="rb-all-summary-btn rb-all-top"
          :class="{ active: !selectedBatchNo }"
          @click="selectBatch('')"
        >
          <span><b>{{ scopeLabel }}所有批次</b><small>汇总总览（共 {{ batches.length }} 批）</small></span>
          <span class="rb-card-amt">{{ formatCurrency(allBatchTotal) }}</span>
        </button>

        <div class="rb-batch-cards">
          <div
            v-for="b in batches"
            :key="b.batchNo"
            class="rb-batch-card"
            :class="{ active: selectedBatchNo === b.batchNo }"
          >
            <input
              v-if="canWrite"
              type="checkbox"
              class="rb-card-check"
              :checked="checkedBatchNos.includes(b.batchNo)"
              :aria-label="`勾选批次 ${b.batchNo} 用于凭证连打`"
              @change="toggleCheckBatch(b.batchNo, ($event.target as HTMLInputElement).checked)"
            >
            <button type="button" class="rb-card-btn" @click="selectBatch(b.batchNo)">
              <span class="rb-card-main">
                <b>{{ b.batchNo }}</b>
                <small>{{ b.date }} · {{ b.count }} 笔 · {{ b.sourceKind === 'travel' ? '差旅报账' : '发票报账' }}</small>
              </span>
              <span class="rb-card-amt">{{ formatCurrency(b.totalAmount) }}</span>
            </button>
          </div>
          <p v-if="!batches.length && !busy" class="rb-empty-side">{{ scopeLabel }}暂无已确认的报账批次</p>
        </div>
      </aside>

      <!-- Right Detail Area -->
      <section class="rb-detail-panel">
        <template v-if="selectedBatchMeta && activeReport">
          <div class="rb-batch-header">
            <div>
              <h3>
                <button type="button" class="rb-back-link" @click="selectBatch('')">← 返回{{ scopeLabel }}所有批次</button>
                <span>批次 {{ selectedBatchMeta.batchNo }}</span>
                <span class="rb-kind-tag" :class="selectedBatchMeta.sourceKind">
                  {{ selectedBatchMeta.sourceKind === 'travel' ? '差旅批次' : '发票批次' }}
                </span>
              </h3>
              <p class="rb-sub">
                报账日期：{{ activeReport.date }} · 共 {{ activeReport.count }} 笔 · 合计 <b>{{ formatCurrency(activeReport.totalAmount) }}</b>
              </p>
            </div>
            <div v-if="canWrite" class="rb-batch-actions">
              <ElButton size="small" type="primary" @click="openBatchReportModal('detail')">查看 / 打印明细表</ElButton>
              <ElButton size="small" type="primary" plain @click="openBatchReportModal('voucher')">打印报销凭证</ElButton>
              <ElButton size="small" type="success" @click="downloadBatchXlsx(selectedBatchMeta.batchNo)">下载导入用表 (.xlsx)</ElButton>
              <ElButton
                v-if="canRevertBatch(selectedBatchMeta)"
                size="small"
                type="danger"
                :disabled="busy"
                @click="revertCurrentBatch"
              >撤销该批</ElButton>
            </div>
          </div>

          <div class="ui-table-wrap">
            <table class="rb-table">
              <thead>
                <tr>
                  <th style="width: 54px">序号</th>
                  <th>实际收款人</th>
                  <th>记账科目</th>
                  <th style="width: 120px; text-align: right">本次报账金额</th>
                  <th>摘要</th>
                  <th>开户行 / 收款账号</th>
                  <th>单据号 / 备注</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="d in activeReport.detailRows" :key="d.seq">
                  <td>{{ d.seq }}</td>
                  <td class="strong">{{ d.payeeName }}</td>
                  <td>{{ d.reimbursementSubject }} <small class="mono muted">({{ d.deptEcoClass }})</small></td>
                  <td class="money">{{ formatCurrency(d.amount) }}</td>
                  <td>{{ d.summary }}</td>
                  <td>
                    <div>{{ d.payeeBank }}</div>
                    <small class="mono muted">{{ d.payeeAccount }}</small>
                  </td>
                  <td>
                    <div class="mono">{{ d.invoiceNo || d.sourceNo || '—' }}</div>
                    <small v-if="d.remark || d.notes" class="muted">{{ [d.remark, d.notes].filter(Boolean).join('；') }}</small>
                    <ElButton
                      v-if="d.sourceType === 'invoice' && archivedInvoices.some(i => i.uid === d.uid && i.has_attachment)"
                      size="small"
                      link
                      type="primary"
                      @click="previewArchivedInvoiceAttachment(d.uid)"
                    >查看电子票</ElButton>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>

        <template v-else>
          <div class="rb-batch-header">
            <div>
              <h3>{{ scopeLabel }}所有报账批次（共 {{ batches.length }} 批，合计 {{ formatCurrency(allBatchTotal) }}）</h3>
              <p class="rb-sub">勾选多个批次可一键连打《报销凭证》；点击任意批次号或「查看明细」可进入单批次详情。</p>
            </div>
            <div class="rb-overview-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                class="rb-subtab-btn"
                :class="{ active: overviewSubTab === 'batches' }"
                @click="overviewSubTab = 'batches'"
              >按批次总览（{{ batches.length }} 批）</button>
              <button
                type="button"
                role="tab"
                class="rb-subtab-btn"
                :class="{ active: overviewSubTab === 'invoices' }"
                @click="overviewSubTab = 'invoices'"
              >已报完发票明细（{{ archivedInvoices.length }} 张）</button>
            </div>
          </div>

          <template v-if="overviewSubTab === 'batches'">
            <p v-if="!batches.length && !busy" class="ui-empty">{{ scopeLabel }}暂无已生成的报账批次。</p>
            <div v-else class="ui-table-wrap">
              <table class="rb-table">
                <thead>
                  <tr>
                    <th v-if="canWrite" style="width: 38px">
                      <input
                        type="checkbox"
                        :checked="allChecked"
                        aria-label="全选列表中的报账批次"
                        @change="toggleAllBatches(($event.target as HTMLInputElement).checked)"
                      >
                    </th>
                    <th>批次号</th>
                    <th>报账日期</th>
                    <th>批次类型</th>
                    <th style="width: 84px">笔数</th>
                    <th style="width: 130px; text-align: right">批次金额</th>
                    <th>快捷操作</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="b in batches" :key="b.batchNo">
                    <td v-if="canWrite">
                      <input
                        type="checkbox"
                        :checked="checkedBatchNos.includes(b.batchNo)"
                        :aria-label="`勾选批次 ${b.batchNo}`"
                        @change="toggleCheckBatch(b.batchNo, ($event.target as HTMLInputElement).checked)"
                      >
                    </td>
                    <td class="nowrap">
                      <button type="button" class="rb-link-btn mono strong nowrap" @click="selectBatch(b.batchNo)">
                        {{ b.batchNo }}
                      </button>
                    </td>
                    <td class="mono nowrap">{{ b.date }}</td>
                    <td class="nowrap">
                      <span class="rb-kind-tag" :class="b.sourceKind">
                        {{ b.sourceKind === 'travel' ? '差旅报账' : '发票报账' }}
                      </span>
                    </td>
                    <td class="nowrap">{{ b.count }} 笔</td>
                    <td class="money strong nowrap">{{ formatCurrency(b.totalAmount) }}</td>
                    <td class="rb-row-btns">
                      <ElButton size="small" link type="primary" @click="selectBatch(b.batchNo)">查看明细</ElButton>
                      <template v-if="canWrite">
                        <ElButton size="small" link type="primary" @click="openAnyBatchReportModal(b.batchNo, 'detail')">打印明细表</ElButton>
                        <ElButton size="small" link type="primary" @click="openAnyBatchReportModal(b.batchNo, 'voucher')">报销凭证</ElButton>
                        <ElButton size="small" link type="success" @click="downloadBatchXlsx(b.batchNo)">下载导入表</ElButton>
                        <ElButton v-if="canRevertBatch(b)" size="small" link type="danger" :disabled="busy" @click="revertBatchItem(b)">撤销</ElButton>
                      </template>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>

          <template v-else>
            <p v-if="!archivedInvoices.length && !busy" class="ui-empty">{{ scopeLabel }}暂无已报完归档的发票记录（未报完的分批发票保留在「发票登记」待报列表中）。</p>
            <div v-else class="ui-table-wrap">
              <table class="rb-table">
                <thead>
                  <tr>
                    <th>归档批次</th>
                    <th>实际收款人</th>
                    <th>记账科目</th>
                    <th style="text-align: right">支付总额</th>
                    <th>摘要</th>
                    <th>发票号码</th>
                    <th>附件</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="inv in archivedInvoices" :key="inv.uid">
                    <td>
                      <button v-if="inv.batch_no" type="button" class="rb-link-btn mono" @click="selectBatch(inv.batch_no)">
                        {{ inv.batch_no }}
                      </button>
                      <span v-else>—</span>
                    </td>
                    <td class="strong">{{ inv.actual_payee }}</td>
                    <td>{{ inv.reimbursement_subject || '—' }}</td>
                    <td class="money">{{ formatCurrency(inv.pay_amount) }}</td>
                    <td>{{ inv.summary || '—' }}</td>
                    <td class="mono">{{ inv.invoice_no || '—' }}</td>
                    <td>
                      <ElButton v-if="inv.has_attachment" size="small" link type="primary" @click="previewArchivedInvoiceAttachment(inv.uid)">
                        查看
                      </ElButton>
                      <span v-else class="muted">—</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>
        </template>
      </section>
    </div>

    <!-- Attachment viewer modal -->
    <div v-if="attachmentPreview.open" class="rb-att-backdrop" @click.self="attachmentPreview.open = false">
      <section class="rb-att-dialog" role="dialog" aria-modal="true">
        <header class="rb-att-head">
          <strong>{{ attachmentPreview.title }}</strong>
          <button type="button" class="rb-x" @click="attachmentPreview.open = false">×</button>
        </header>
        <div class="rb-att-body">
          <iframe
            v-if="attachmentPreview.mimeType === 'application/pdf'"
            :src="attachmentUrl(attachmentPreview.uid)"
            class="rb-att-frame"
          />
          <img
            v-else-if="attachmentPreview.mimeType?.startsWith('image/')"
            :src="attachmentUrl(attachmentPreview.uid)"
            class="rb-att-img"
            alt="电子发票"
          >
          <div v-else class="rb-att-ofd">
            <p>{{ attachmentPreview.fileName || '电子发票附件' }}</p>
            <a :href="attachmentUrl(attachmentPreview.uid)" target="_blank" rel="noopener">下载原文件</a>
          </div>
        </div>
      </section>
    </div>

    <ReimburseReportModal
      v-model="reportModalOpen"
      :school-uid="schoolUid"
      :pkg="modalPackage"
      :extra-voucher-packages="multiVoucherPackages"
      :initial-tab="reportInitialTab"
      :confirmable="false"
      :can-write-settings="canWrite"
      @expired="emit('expired')"
    />
  </section>
</template>

<style scoped>
.rb-archived-page { display: grid; gap: 0.9rem; }
.rb-filter-bar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 0.75rem; }
.rb-filter-inputs { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 0.6rem; }
.rb-month-input { height: 32px; padding: 0 8px; border: 1px solid #dcdfe6; border-radius: 4px; font: inherit; }
.rb-filter-right { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; }
.rb-tpl-control { display: flex; flex-wrap: wrap; align-items: center; gap: 0.45rem; }
.rb-tpl-badge { font-size: 0.8rem; color: #0f766e; background: #f0fdfa; border: 1px solid #99f6e4; border-radius: 6px; padding: 2px 8px; max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rb-multi-print { display: flex; align-items: center; gap: 0.6rem; font-size: 0.9rem; }

.rb-workbench {
  display: grid;
  grid-template-columns: 270px 1fr;
  gap: 1rem;
  min-height: 520px;
}
.rb-batch-sidebar {
  border: 1px solid var(--ui-border, #e2e8f0);
  border-radius: 10px;
  background: #f8fafc;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.rb-sidebar-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 12px;
  border-bottom: 1px solid #e2e8f0;
  font-weight: 600;
  font-size: 0.9rem;
}
.rb-badge {
  font-size: 0.78rem;
  padding: 1px 8px;
  border-radius: 999px;
  background: #e2e8f0;
}
.rb-batch-cards {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
  display: grid;
  align-content: start;
  gap: 6px;
}
.rb-batch-card {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #fff;
}
.rb-batch-card.active {
  border-color: #0f766e;
  background: #f0fdfa;
}
.rb-card-check { flex: 0 0 auto; cursor: pointer; }
.rb-card-btn {
  flex: 1;
  border: 0;
  background: none;
  display: flex;
  justify-content: space-between;
  align-items: center;
  text-align: left;
  cursor: pointer;
  font: inherit;
  padding: 2px 0;
}
.rb-card-main { display: grid; gap: 2px; }
.rb-card-main b { font-size: 0.9rem; color: #0f172a; }
.rb-card-main small { font-size: 0.76rem; color: #64748b; }
.rb-card-amt { font-weight: 700; font-size: 0.88rem; color: #0f766e; font-variant-numeric: tabular-nums; }
.rb-empty-side { text-align: center; color: #64748b; font-size: 0.86rem; padding: 2rem 0.5rem; }
.rb-all-summary-btn {
  border: 0;
  border-top: 1px solid #e2e8f0;
  background: #fff;
  padding: 10px 12px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  cursor: pointer;
  font: inherit;
  text-align: left;
}
.rb-all-summary-btn.active { background: #f0fdfa; }
.rb-all-summary-btn small { display: block; font-size: 0.76rem; color: #64748b; }

.rb-detail-panel {
  border: 1px solid var(--ui-border, #e2e8f0);
  border-radius: 10px;
  background: #fff;
  padding: 14px 16px;
  display: grid;
  align-content: start;
  gap: 0.85rem;
}
.rb-batch-header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem;
  padding-bottom: 10px;
  border-bottom: 1px solid #e2e8f0;
}
.rb-batch-header h3 { margin: 0; font-size: 1.05rem; display: flex; align-items: center; gap: 8px; }
.rb-sub { margin: 4px 0 0; font-size: 0.86rem; color: #64748b; }
.rb-kind-tag {
  display: inline-block;
  font-size: 0.76rem;
  padding: 2px 8px;
  border-radius: 999px;
  font-weight: 500;
  white-space: nowrap;
}
.rb-table th { background: #f8fafc; font-weight: 600; color: #334155; white-space: nowrap; }
.nowrap { white-space: nowrap; }
.rb-kind-tag.invoice { background: #e0f2fe; color: #0369a1; }
.rb-kind-tag.travel { background: #fef3c7; color: #b45309; }
.rb-batch-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.rb-batch-actions :deep(.el-button) { margin-left: 0; }

.rb-table { width: 100%; border-collapse: collapse; font-size: 0.89rem; }
.rb-table th, .rb-table td { padding: 0.5rem 0.65rem; border-bottom: 1px solid #e2e8f0; text-align: left; }
.rb-table th { background: #f8fafc; font-weight: 600; color: #334155; }
.rb-table td.strong { font-weight: 600; }
.rb-table td.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.84rem; }
.rb-table td.money { text-align: right; font-variant-numeric: tabular-nums; }
.muted { color: #64748b; font-size: 0.8rem; }
.rb-all-top {
  border-top: 0;
  border-bottom: 1px solid #e2e8f0;
}
.rb-back-link {
  border: 0;
  background: #f1f5f9;
  color: #334155;
  border-radius: 6px;
  padding: 3px 8px;
  font-size: 0.82rem;
  font-weight: 500;
  cursor: pointer;
}
.rb-back-link:hover { background: #e2e8f0; }
.rb-overview-tabs {
  display: inline-flex;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  overflow: hidden;
  background: #f8fafc;
}
.rb-subtab-btn {
  border: 0;
  background: transparent;
  padding: 5px 12px;
  font-size: 0.84rem;
  cursor: pointer;
  color: #475569;
}
.rb-subtab-btn.active {
  background: #0f766e;
  color: #fff;
  font-weight: 600;
}
.rb-row-btns { display: flex; flex-wrap: wrap; gap: 6px; }
.rb-row-btns :deep(.el-button) { margin-left: 0; }
.rb-link-btn { border: 0; background: none; color: #0f766e; text-decoration: underline; cursor: pointer; font: inherit; padding: 0; }

.rb-att-backdrop {
  position: fixed;
  inset: 0;
  z-index: 85;
  background: rgba(15, 23, 42, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}
.rb-att-dialog {
  width: min(94vw, 960px);
  height: min(88vh, 780px);
  background: #fff;
  border-radius: 12px;
  display: grid;
  grid-template-rows: auto 1fr;
  overflow: hidden;
}
.rb-att-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 16px;
  border-bottom: 1px solid #e2e8f0;
}
.rb-x { border: 0; background: none; font-size: 22px; cursor: pointer; }
.rb-att-body { background: #1e293b; display: flex; align-items: center; justify-content: center; overflow: auto; }
.rb-att-frame { width: 100%; height: 100%; border: 0; background: #fff; }
.rb-att-img { max-width: 100%; max-height: 100%; object-fit: contain; }
.rb-att-ofd { color: #fff; text-align: center; }
.rb-att-ofd a { color: #38bdf8; }

@media (max-width: 900px) {
  .rb-workbench { grid-template-columns: 1fr; }
}
</style>
