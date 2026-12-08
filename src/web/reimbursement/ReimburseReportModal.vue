<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import voucherBgUrl from './reimbursement-voucher.background.jpg'
import {
  buildExpenseSubjectSummary,
  datePartsOfText,
  formatAmount,
  formatCurrency,
  formatGridAmount,
  reimburseDownload,
  reimburseRequest,
  reimbursementVoucherTemplateItems,
  toAccountingMoney,
  toUpperMoney,
  voucherTemplateItemStyle,
  voucherTemplateItemText,
  type ReimbursePackage,
  type VoucherTemplateItem,
} from './reimburse-api'
import {
  buildPaginatedDetailPages,
  defaultDetailPrintLayout,
  PRINT_FONT_OPTIONS,
  resolveFontCss,
  type ReimburseDetailPrintLayout,
} from './reimburse-report-preview'

const props = defineProps<{
  modelValue: boolean
  schoolUid: string
  pkg: ReimbursePackage | null
  extraVoucherPackages?: ReimbursePackage[]
  confirmable?: boolean
  confirmBusy?: boolean
  initialTab?: 'detail' | 'voucher' | 'import'
  canWriteSettings?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  confirm: []
  expired: []
}>()

type ActiveTab = 'detail' | 'voucher' | 'import'
type VoucherMode = 'overprint-sheet' | 'overprint-a4-rot' | 'plain-a4-continuous'

interface VoucherPrintConfig {
  mode: VoucherMode
  fontFamily: string
  offsetXmm: number
  offsetYmm: number
  title: string
}

const activeTab = ref<ActiveTab>('detail')
const detailLayout = reactive<ReimburseDetailPrintLayout>(defaultDetailPrintLayout('a4'))
const voucherConfig = reactive<VoucherPrintConfig>({
  mode: 'plain-a4-continuous',
  fontFamily: 'SimSun',
  offsetXmm: 0,
  offsetYmm: 0,
  title: '报销凭证汇总表',
})

const sourceSheetRef = ref<HTMLElement | null>(null)
const paginatedContainerRef = ref<HTMLElement | null>(null)
const printHostRef = ref<HTMLElement | null>(null)
const printHtml = ref('')
const previewPageCount = ref(0)
const previewError = ref('')
const downloading = ref(false)
let saveTimer: ReturnType<typeof setTimeout> | undefined

const voucherPackages = computed<ReimbursePackage[]>(() => {
  if (props.extraVoucherPackages && props.extraVoucherPackages.length > 0) {
    return props.extraVoucherPackages
  }
  return props.pkg ? [props.pkg] : []
})

const plainVoucherPages = computed<ReimbursePackage[][]>(() => {
  const list = voucherPackages.value
  const pages: ReimbursePackage[][] = []
  for (let i = 0; i < list.length; i += 2) {
    pages.push(list.slice(i, i + 2))
  }
  return pages
})

const printMonthLabel = computed(() => {
  const d = props.pkg?.date || ''
  const m = d.slice(5, 7).replace(/^0/, '')
  return m || ''
})

function buildVoucherMap(p: ReimbursePackage): Record<string, string> {
  const total = Number(p.totalAmount || 0)
  const actual = Math.max(0, total)
  return {
    项目: '报账',
    报账单位: p.unitName || '',
    报销金额: formatGridAmount(total),
    未付款金额: '',
    实际付款金额: formatGridAmount(actual),
    支付令: formatGridAmount(actual),
    科目: buildExpenseSubjectSummary(p.voucherRows || [], total),
  }
}

function formatOverprintField(p: ReimbursePackage, item: VoucherTemplateItem): string {
  return voucherTemplateItemText(item, p.date || '', buildVoucherMap(p))
}

function subjectSummaryLines(p: ReimbursePackage): string[] {
  const txt = buildExpenseSubjectSummary(p.voucherRows || [], Number(p.totalAmount || 0))
  return txt ? txt.split('\n').filter(Boolean) : []
}

async function loadSavedSettings() {
  try {
    const res = (await reimburseRequest(props.schoolUid, 'settings')) as { settings?: Record<string, string> }
    const saved = res?.settings || {}
    if (saved.detailReportLayout) {
      const parsed = JSON.parse(saved.detailReportLayout) as Partial<ReimburseDetailPrintLayout>
      Object.assign(detailLayout, {
        ...defaultDetailPrintLayout(parsed.paper === 'small' ? 'small' : 'a4'),
        ...parsed,
      })
    }
    if (saved.voucherPrintLayout) {
      const parsed = JSON.parse(saved.voucherPrintLayout) as Partial<VoucherPrintConfig>
      if (parsed.mode === 'overprint-sheet' || parsed.mode === 'overprint-a4-rot' || parsed.mode === 'plain-a4-continuous') {
        voucherConfig.mode = parsed.mode
      }
      if (typeof parsed.fontFamily === 'string' && parsed.fontFamily) voucherConfig.fontFamily = parsed.fontFamily
      if (typeof parsed.offsetXmm === 'number' && Number.isFinite(parsed.offsetXmm)) voucherConfig.offsetXmm = parsed.offsetXmm
      if (typeof parsed.offsetYmm === 'number' && Number.isFinite(parsed.offsetYmm)) voucherConfig.offsetYmm = parsed.offsetYmm
      if (typeof parsed.title === 'string' && parsed.title.trim()) voucherConfig.title = parsed.title.trim()
    }
  } catch {
    // Keep defaults if settings unavailable
  }
}

function scheduleSaveSettings() {
  if (props.canWriteSettings === false) return
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    void reimburseRequest(props.schoolUid, 'settings', {
      method: 'PUT',
      body: {
        detailReportLayout: JSON.stringify(detailLayout),
        voucherPrintLayout: JSON.stringify(voucherConfig),
      },
    }).catch(() => undefined)
  }, 400)
}

async function refreshDetailPagination() {
  if (!props.modelValue || activeTab.value !== 'detail' || !props.pkg) return
  await nextTick()
  if (document.fonts?.ready) await document.fonts.ready
  if (!sourceSheetRef.value || !paginatedContainerRef.value) return
  const result = buildPaginatedDetailPages(sourceSheetRef.value, paginatedContainerRef.value, detailLayout)
  previewPageCount.value = result.pageCount
  previewError.value = result.error
}

watch(
  () => [props.modelValue, props.pkg, props.initialTab] as const,
  async ([visible, , initTab]) => {
    if (!visible) return
    activeTab.value = initTab ?? 'detail'
    await loadSavedSettings()
    await refreshDetailPagination()
  },
  { immediate: true },
)

watch(
  () => [
    activeTab.value,
    detailLayout.paper,
    detailLayout.fontFamily,
    detailLayout.scalePercent,
    detailLayout.offsetXmm,
    detailLayout.offsetYmm,
    detailLayout.marginTopBottomMm,
    detailLayout.marginSideMm,
  ],
  () => {
    void refreshDetailPagination()
  },
)

function onDetailSettingChange() {
  scheduleSaveSettings()
  void refreshDetailPagination()
}

function onVoucherSettingChange() {
  scheduleSaveSettings()
}

function resetCurrentLayout() {
  if (activeTab.value === 'detail') {
    Object.assign(detailLayout, defaultDetailPrintLayout(detailLayout.paper))
    onDetailSettingChange()
  } else if (activeTab.value === 'voucher') {
    voucherConfig.offsetXmm = 0
    voucherConfig.offsetYmm = 0
    voucherConfig.fontFamily = 'SimSun'
    if (!voucherConfig.title.trim()) voucherConfig.title = '报销凭证汇总表'
    onVoucherSettingChange()
  }
}

function formatImportCell(row: Record<string, unknown>, header: string): string {
  const val = row[header]
  if (header.includes('金额')) return formatAmount(val)
  return val == null ? '' : String(val)
}

async function downloadImportXlsx() {
  if (!props.pkg || downloading.value) return
  downloading.value = true
  try {
    await reimburseDownload(
      props.schoolUid,
      'batches/preview-import-xlsx',
      `报账导入_${props.pkg.batchNo}.xlsx`,
      { batchNo: props.pkg.batchNo, importRows: props.pkg.importRows },
    )
  } finally {
    downloading.value = false
  }
}

const PRINT_COMMON_CSS = `
.rb-print-host table { border-collapse: collapse; width: 100%; }
.rb-print-host .detail-print-title { text-align: center; font-size: 16pt; font-weight: 700; margin: 0 0 4mm; color: #000; }
.rb-print-host .detail-meta-bar { display: flex; justify-content: space-between; font-size: 9.5pt; margin-bottom: 2mm; color: #000; }
.rb-print-host .detail-print-table th,
.rb-print-host .detail-print-table td {
  border: 1px solid #000;
  padding: 1.6mm 2.2mm;
  font-size: 10.5pt;
  color: #000;
  vertical-align: middle;
}
.rb-print-host .detail-print-table th { text-align: center; font-weight: 700; }
.rb-print-host .detail-print-table td.seq { width: 14mm; text-align: center; }
.rb-print-host .detail-print-table td.money { width: 32mm; text-align: right; font-variant-numeric: tabular-nums; }
.rb-print-host .reimburse-no-print { display: none !important; }

/* Overprint 230x132mm sheet */
.rb-overprint-page {
  width: 230mm;
  height: 132mm;
  position: relative;
  overflow: hidden;
  background: #fff;
  color: #000;
  page-break-after: always;
}
.rb-overprint-page:last-child { page-break-after: auto; }
.rb-overprint-field {
  position: absolute;
  color: #000;
  white-space: nowrap;
  line-height: 1.25;
}
.rb-overprint-field.is-multiline {
  white-space: pre-wrap;
  line-height: 1.35;
}

/* Plain A4 2-up continuous voucher sheet */
.rb-plain-a4-page {
  width: 210mm;
  height: 296mm;
  box-sizing: border-box;
  padding: 6mm 10mm;
  background: #fff;
  color: #000;
  page-break-after: always;
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
}
.rb-plain-a4-page:last-child { page-break-after: auto; }
.rb-plain-voucher-half {
  height: 136mm;
  box-sizing: border-box;
  padding: 3mm 2mm;
  position: relative;
}
.rb-plain-cut-line {
  border-top: 1px dashed #666;
  margin: 2mm 0;
  height: 0;
}
.rb-plain-title-wrap { text-align: center; margin-bottom: 3.5mm; }
.rb-plain-title {
  display: inline-block;
  font-size: 16pt;
  font-weight: 700;
  letter-spacing: 0.12em;
  padding: 0 6mm 1.2mm;
  border-bottom: 3px double #000;
}
.rb-plain-top-meta {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  font-size: 10pt;
  margin-bottom: 1.8mm;
}
.rb-plain-grid { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 10pt; }
.rb-plain-grid th, .rb-plain-grid td {
  border: 1px solid #000;
  padding: 1.1mm 2mm;
  color: #000;
  vertical-align: middle;
}
.rb-plain-grid th { text-align: center; font-weight: 700; height: 7.2mm; }
.rb-plain-grid td { height: 7.6mm; }
.rb-plain-amt-cell { display: flex; justify-content: space-between; align-items: center; gap: 3mm; }
.rb-plain-amt-num { font-variant-numeric: tabular-nums; white-space: nowrap; min-width: 28mm; text-align: left; }
.rb-plain-remark-cell {
  vertical-align: top !important;
  padding: 2mm !important;
  font-size: 9.5pt;
  line-height: 1.45;
}
.rb-plain-subjects { margin-top: 2.5mm; white-space: pre-wrap; font-size: 9.5pt; line-height: 1.4; }
.rb-plain-sign-bar {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  font-size: 10pt;
  margin-top: 2.5mm;
  padding-left: 2mm;
}
`

function triggerWindowPrint(pageCssRule: string, extraPrintCss = ''): Promise<void> {
  const style = document.createElement('style')
  style.id = 'reimburse-active-print-style'
  style.textContent = `
${PRINT_COMMON_CSS}
@media print {
  @page { ${pageCssRule} }
  body * { visibility: hidden !important; }
  .rb-print-host, .rb-print-host * { visibility: visible !important; }
  .rb-print-host {
    position: absolute !important;
    left: 0 !important;
    top: 0 !important;
    width: 100% !important;
    display: block !important;
    background: #fff !important;
    color: #000 !important;
    z-index: 999999 !important;
  }
  ${extraPrintCss}
}
`
  document.body.appendChild(style)
  return new Promise(resolve => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      window.removeEventListener('afterprint', finish)
      style.remove()
      printHtml.value = ''
      resolve()
    }
    window.addEventListener('afterprint', finish)
    window.print()
    setTimeout(finish, 600)
  })
}

async function printCurrentTab() {
  if (!props.pkg) return
  if (activeTab.value === 'detail') {
    await refreshDetailPagination()
    if (previewError.value || !paginatedContainerRef.value) return
    printHtml.value = paginatedContainerRef.value.innerHTML
    await nextTick()
    await triggerWindowPrint('size: 210mm 297mm; margin: 0;')
    return
  }

  if (activeTab.value === 'voucher') {
    const fontCss = resolveFontCss(voucherConfig.fontFamily)
    if (voucherConfig.mode === 'plain-a4-continuous') {
      const container = document.getElementById('rb-plain-voucher-preview')
      if (!container) return
      printHtml.value = container.innerHTML
      await nextTick()
      await triggerWindowPrint(
        'size: 210mm 297mm; margin: 0;',
        `.rb-plain-voucher-half { transform: translate(${voucherConfig.offsetXmm}mm, ${voucherConfig.offsetYmm}mm); font-family: ${fontCss}; }`,
      )
    } else if (voucherConfig.mode === 'overprint-sheet') {
      const container = document.getElementById('rb-overprint-voucher-preview')
      if (!container) return
      printHtml.value = container.innerHTML
      await nextTick()
      await triggerWindowPrint(
        'margin: 0;',
        `.rb-overprint-page { background-image: none !important; transform: translate(${voucherConfig.offsetXmm}mm, ${voucherConfig.offsetYmm}mm); font-family: ${fontCss}; }`,
      )
    } else {
      // Laser printer A4 rotated 90 degrees for 230x132mm pre-printed slip
      const container = document.getElementById('rb-overprint-voucher-preview')
      if (!container) return
      printHtml.value = container.innerHTML
      await nextTick()
      await triggerWindowPrint(
        'size: 210mm 297mm; margin: 0;',
        `.rb-overprint-page {
          background-image: none !important;
          font-family: ${fontCss};
          transform-origin: top left;
          transform: translate(${voucherConfig.offsetXmm}mm, ${voucherConfig.offsetYmm}mm) translateX(132mm) rotate(90deg);
        }`,
      )
    }
  }
}

onMounted(() => {
  void loadSavedSettings()
})
</script>

<template>
  <div v-if="modelValue && pkg" class="rb-modal-backdrop" @click.self="emit('update:modelValue', false)">
    <section class="rb-modal" role="dialog" aria-modal="true" :aria-label="`报账批次 ${pkg.batchNo}`">
      <header class="rb-modal-head">
        <div class="rb-head-title">
          <strong>报账批次 {{ pkg.batchNo }}</strong>
          <span class="rb-meta-pill">{{ pkg.date }}</span>
          <span class="rb-meta-pill">{{ pkg.count }} 笔</span>
          <span class="rb-meta-amount">{{ formatCurrency(pkg.totalAmount) }}</span>
        </div>
        <button type="button" class="rb-close-btn" aria-label="关闭" @click="emit('update:modelValue', false)">×</button>
      </header>

      <div v-if="pkg.mappingNotes?.length" class="rb-mapping-banner">
        <p v-for="(note, idx) in pkg.mappingNotes" :key="idx">{{ note }}</p>
      </div>

      <!-- Tab switcher & print toolbar -->
      <div class="rb-toolbar">
        <div class="rb-tab-buttons" role="tablist">
          <button
            type="button"
            role="tab"
            :class="{ active: activeTab === 'detail' }"
            @click="activeTab = 'detail'"
          >报账明细表</button>
          <button
            type="button"
            role="tab"
            :class="{ active: activeTab === 'voucher' }"
            @click="activeTab = 'voucher'"
          >报销凭证{{ voucherPackages.length > 1 ? `（共 ${voucherPackages.length} 批连打）` : '' }}</button>
          <button
            type="button"
            role="tab"
            :class="{ active: activeTab === 'import' }"
            @click="activeTab = 'import'"
          >导入用电子表格（13 列）</button>
        </div>

        <div class="rb-toolbar-actions">
          <ElButton
            v-if="activeTab === 'detail' || activeTab === 'voucher'"
            size="small"
            type="primary"
            plain
            :disabled="activeTab === 'detail' && Boolean(previewError)"
            @click="printCurrentTab"
          >打印当前页签</ElButton>
          <ElButton size="small" type="success" :loading="downloading" @click="downloadImportXlsx">
            下载导入用表 (.xlsx)
          </ElButton>
        </div>
      </div>

      <!-- Per-tab print layout controls -->
      <div v-if="activeTab === 'detail'" class="rb-controls-bar">
        <label>
          <span>纸张规格</span>
          <select v-model="detailLayout.paper" @change="onDetailSettingChange">
            <option value="a4">A4（整张 210×297mm）</option>
            <option value="small">小纸张（A4 顶部 210×130mm 裁剪）</option>
          </select>
        </label>
        <label>
          <span>字体</span>
          <select v-model="detailLayout.fontFamily" @change="onDetailSettingChange">
            <option v-for="f in PRINT_FONT_OPTIONS" :key="f.value" :value="f.value">{{ f.label }}</option>
          </select>
        </label>
        <label>
          <span>缩放 %</span>
          <input v-model.number="detailLayout.scalePercent" type="number" min="50" max="160" step="1" @change="onDetailSettingChange">
        </label>
        <label>
          <span>左右偏移 mm</span>
          <input v-model.number="detailLayout.offsetXmm" type="number" min="-30" max="30" step="0.5" @change="onDetailSettingChange">
        </label>
        <label>
          <span>上下偏移 mm</span>
          <input v-model.number="detailLayout.offsetYmm" type="number" min="-30" max="30" step="0.5" @change="onDetailSettingChange">
        </label>
        <label>
          <span>上下边距 mm</span>
          <input v-model.number="detailLayout.marginTopBottomMm" type="number" min="0" max="40" step="1" @change="onDetailSettingChange">
        </label>
        <label>
          <span>左右边距 mm</span>
          <input v-model.number="detailLayout.marginSideMm" type="number" min="0" max="40" step="1" @change="onDetailSettingChange">
        </label>
        <ElButton size="small" link @click="resetCurrentLayout">恢复默认</ElButton>
      </div>

      <div v-else-if="activeTab === 'voucher'" class="rb-controls-bar">
        <label>
          <span>打印方式</span>
          <select v-model="voucherConfig.mode" @change="onVoucherSettingChange">
            <option value="plain-a4-continuous">A4 白纸连框线全打（普通激光机 · 可一页双联连打）</option>
            <option value="overprint-sheet">预印凭证纸套打 · 单据纸（针式机 230×132mm）</option>
            <option value="overprint-a4-rot">预印凭证纸套打 · A4 竖塞自动转 90°（激光机手动槽）</option>
          </select>
        </label>
        <label v-if="voucherConfig.mode === 'plain-a4-continuous'">
          <span>单据标题</span>
          <ElInput v-model="voucherConfig.title" size="small" style="width: 220px" @change="onVoucherSettingChange" />
        </label>
        <label>
          <span>字体</span>
          <select v-model="voucherConfig.fontFamily" @change="onVoucherSettingChange">
            <option v-for="f in PRINT_FONT_OPTIONS" :key="f.value" :value="f.value">{{ f.label }}</option>
          </select>
        </label>
        <label>
          <span>左右偏移 mm</span>
          <input v-model.number="voucherConfig.offsetXmm" type="number" min="-45" max="45" step="0.5" @change="onVoucherSettingChange">
        </label>
        <label>
          <span>上下偏移 mm</span>
          <input v-model.number="voucherConfig.offsetYmm" type="number" min="-45" max="45" step="0.5" @change="onVoucherSettingChange">
        </label>
        <ElButton size="small" link @click="resetCurrentLayout">恢复默认偏移</ElButton>
        <span class="rb-print-tip">
          提示：浏览器打印框中请将「边距」设为「无」、「缩放」设为「100%」。
        </span>
      </div>

      <!-- Body -->
      <div class="rb-modal-body">
        <!-- Tab 1: Detail Report -->
        <div v-show="activeTab === 'detail'" class="rb-preview-stage">
          <p v-if="previewError" class="ui-error" role="alert">{{ previewError }}</p>
          <!-- Hidden source DOM for real-font pagination measurement -->
          <section ref="sourceSheetRef" class="rb-source-hidden">
            <h2 class="detail-print-title">{{ pkg.unitName }}{{ printMonthLabel }}月份报账明细表</h2>
            <div class="detail-meta-bar">
              <span>批次号：{{ pkg.batchNo }}</span>
              <span>报账日期：{{ pkg.date }}</span>
              <span>单位：元</span>
            </div>
            <table class="detail-print-table">
              <thead>
                <tr>
                  <th style="width: 14mm">序号</th>
                  <th>收款人</th>
                  <th style="width: 38mm">记账科目</th>
                  <th style="width: 32mm">金额</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in pkg.detailRows" :key="row.seq">
                  <td class="seq">{{ row.seq }}</td>
                  <td>{{ row.payeeName }}</td>
                  <td>{{ row.reimbursementSubject }}</td>
                  <td class="money">{{ formatAmount(row.amount) }}</td>
                </tr>
                <tr class="report-total-row">
                  <td colspan="3" style="text-align: center"><b>合　　计（共 {{ pkg.count }} 笔）</b></td>
                  <td class="money"><b>{{ formatAmount(pkg.totalAmount) }}</b></td>
                </tr>
              </tbody>
            </table>
          </section>

          <div ref="paginatedContainerRef" class="rb-paginated-pages"></div>
        </div>

        <!-- Tab 2: Voucher Cover (Plain A4 2-up continuous OR Overprint 230x132mm) -->
        <div v-show="activeTab === 'voucher'" class="rb-preview-stage">
          <!-- Mode A: Plain A4 White Paper Full Table (1 or 2 vouchers per A4 sheet) -->
          <div
            v-if="voucherConfig.mode === 'plain-a4-continuous'"
            id="rb-plain-voucher-preview"
            class="rb-plain-preview-list"
            :style="{ fontFamily: resolveFontCss(voucherConfig.fontFamily) }"
          >
            <div v-for="(pair, pageIdx) in plainVoucherPages" :key="pageIdx" class="rb-plain-a4-page rb-screen-sheet">
              <template v-for="(vPkg, subIdx) in pair" :key="vPkg.batchNo">
                <div v-if="subIdx === 1" class="rb-plain-cut-line"></div>
                <div class="rb-plain-voucher-half">
                  <div class="rb-plain-title-wrap">
                    <span class="rb-plain-title">{{ voucherConfig.title || '报销凭证汇总表' }}</span>
                  </div>
                  <div class="rb-plain-top-meta">
                    <span>报账单位：{{ vPkg.unitName }}</span>
                    <span>
                      {{ datePartsOfText(vPkg.date).year }} 年
                      {{ datePartsOfText(vPkg.date).month }} 月
                      {{ datePartsOfText(vPkg.date).day }} 日
                    </span>
                    <span>单位：元</span>
                  </div>
                  <table class="rb-plain-grid">
                    <colgroup>
                      <col style="width: 44mm">
                      <col style="width: 88mm">
                      <col>
                    </colgroup>
                    <thead>
                      <tr>
                        <th>项　　目</th>
                        <th>金　额　内　容</th>
                        <th>备　　注</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td>报销金额（大写）</td>
                        <td>
                          <div class="rb-plain-amt-cell">
                            <span>{{ toUpperMoney(vPkg.totalAmount) }}</span>
                            <span class="rb-plain-amt-num">{{ toAccountingMoney(vPkg.totalAmount) }}</span>
                          </div>
                        </td>
                        <td rowspan="8" class="rb-plain-remark-cell">
                          <div>① 原始凭证张数：{{ vPkg.count }} 张</div>
                          <div>② 未付款项单位：</div>
                          <div>③ 科目汇总（批次 {{ vPkg.batchNo }}）：</div>
                          <div class="rb-plain-subjects">{{ subjectSummaryLines(vPkg).join('\n') }}</div>
                        </td>
                      </tr>
                      <tr>
                        <td>冲销借款金额（大写）</td>
                        <td><div class="rb-plain-amt-cell"><span></span><span class="rb-plain-amt-num">¥</span></div></td>
                      </tr>
                      <tr>
                        <td>收回借款金额（大写）</td>
                        <td><div class="rb-plain-amt-cell"><span></span><span class="rb-plain-amt-num">¥</span></div></td>
                      </tr>
                      <tr>
                        <td>未付款项金额（大写）</td>
                        <td><div class="rb-plain-amt-cell"><span></span><span class="rb-plain-amt-num">¥</span></div></td>
                      </tr>
                      <tr>
                        <td>实际付款金额（大写）</td>
                        <td>
                          <div class="rb-plain-amt-cell">
                            <span>{{ toUpperMoney(vPkg.totalAmount) }}</span>
                            <span class="rb-plain-amt-num">{{ toAccountingMoney(vPkg.totalAmount) }}</span>
                          </div>
                        </td>
                      </tr>
                      <tr>
                        <td>其中：支付令（大写）</td>
                        <td>
                          <div class="rb-plain-amt-cell">
                            <span>{{ toUpperMoney(vPkg.totalAmount) }}</span>
                            <span class="rb-plain-amt-num">{{ toAccountingMoney(vPkg.totalAmount) }}</span>
                          </div>
                        </td>
                      </tr>
                      <tr>
                        <td>　　　网银转账（大写）</td>
                        <td><div class="rb-plain-amt-cell"><span></span><span class="rb-plain-amt-num">¥</span></div></td>
                      </tr>
                      <tr>
                        <td>　　　异地汇兑（大写）</td>
                        <td><div class="rb-plain-amt-cell"><span></span><span class="rb-plain-amt-num">¥</span></div></td>
                      </tr>
                    </tbody>
                  </table>
                  <div class="rb-plain-sign-bar">
                    <span>经手人：</span>
                    <span>领导签字：</span>
                    <span>复核会计：</span>
                    <span>报账会计：</span>
                  </div>
                </div>
              </template>
              <div v-if="pair.length === 1" class="rb-plain-cut-line"></div>
            </div>
          </div>

          <!-- Mode B: Overprint 230x132mm Pre-printed Slip (Dot-matrix sheet OR Laser A4 rotated 90deg) -->
          <div
            v-else
            id="rb-overprint-voucher-preview"
            class="rb-overprint-preview-list"
            :style="{ fontFamily: resolveFontCss(voucherConfig.fontFamily) }"
          >
            <div
              v-for="vPkg in voucherPackages"
              :key="vPkg.batchNo"
              class="rb-overprint-page rb-screen-sheet"
              :style="{ backgroundImage: `url(${voucherBgUrl})`, backgroundSize: '100% 100%' }"
            >
              <span
                v-for="item in reimbursementVoucherTemplateItems"
                :key="item.id"
                class="rb-overprint-field"
                :class="{ 'is-multiline': item.multiline }"
                :style="voucherTemplateItemStyle(item)"
              >{{ formatOverprintField(vPkg, item) }}</span>
            </div>
          </div>
        </div>

        <!-- Tab 3: 13-Column Fiscal Import Table -->
        <div v-show="activeTab === 'import'" class="rb-import-stage">
          <div class="ui-table-wrap">
            <table class="rb-import-table">
              <thead>
                <tr>
                  <th v-for="h in pkg.importHeaders" :key="h">{{ h }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, rIdx) in pkg.importRows" :key="rIdx">
                  <td v-for="h in pkg.importHeaders" :key="h">{{ formatImportCell(row, h) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <footer class="rb-modal-foot">
        <ElButton @click="emit('update:modelValue', false)">{{ confirmable ? '返回修改' : '关闭' }}</ElButton>
        <ElButton
          v-if="activeTab === 'detail' || activeTab === 'voucher'"
          @click="printCurrentTab"
        >打印当前页签</ElButton>
        <ElButton type="success" :loading="downloading" @click="downloadImportXlsx">下载导入用表 (.xlsx)</ElButton>
        <ElButton
          v-if="confirmable"
          type="primary"
          :loading="confirmBusy"
          @click="emit('confirm')"
        >确认已生成并入库</ElButton>
      </footer>
    </section>

    <Teleport to="body">
      <div ref="printHostRef" class="rb-print-host" v-html="printHtml"></div>
    </Teleport>
  </div>
</template>

<style scoped>
.rb-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  background: rgba(15, 23, 42, 0.48);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}
.rb-modal {
  width: min(96vw, 1280px);
  height: min(92vh, 920px);
  background: var(--ui-surface, #fff);
  border-radius: 12px;
  box-shadow: 0 24px 60px rgba(15, 23, 42, 0.28);
  display: grid;
  grid-template-rows: auto auto auto auto 1fr auto;
  overflow: hidden;
}
.rb-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 20px;
  border-bottom: 1px solid var(--ui-border, #e2e8f0);
}
.rb-head-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 1.05rem;
}
.rb-meta-pill {
  font-size: 0.85rem;
  padding: 2px 8px;
  border-radius: 999px;
  background: #f1f5f9;
  color: #334155;
}
.rb-meta-amount {
  font-weight: 700;
  color: #0f766e;
}
.rb-close-btn {
  border: 0;
  background: none;
  font-size: 24px;
  cursor: pointer;
  color: #64748b;
  line-height: 1;
}
.rb-mapping-banner {
  background: #fffbeb;
  border-bottom: 1px solid #fde68a;
  color: #92400e;
  padding: 6px 20px;
  font-size: 0.85rem;
}
.rb-mapping-banner p { margin: 2px 0; }
.rb-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 8px 20px;
  background: #f8fafc;
  border-bottom: 1px solid var(--ui-border, #e2e8f0);
}
.rb-tab-buttons {
  display: flex;
  gap: 6px;
}
.rb-tab-buttons button {
  padding: 6px 14px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #fff;
  color: #334155;
  font: inherit;
  font-size: 0.88rem;
  cursor: pointer;
}
.rb-tab-buttons button.active {
  background: #0f766e;
  border-color: #0f766e;
  color: #fff;
  font-weight: 600;
}
.rb-toolbar-actions { display: flex; gap: 8px; }
.rb-controls-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 14px;
  padding: 8px 20px;
  border-bottom: 1px solid var(--ui-border, #e2e8f0);
  font-size: 0.84rem;
  background: #fff;
}
.rb-controls-bar label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.rb-controls-bar select,
.rb-controls-bar input {
  padding: 3px 6px;
  border: 1px solid #cbd5e1;
  border-radius: 4px;
  font: inherit;
  font-size: 0.84rem;
}
.rb-controls-bar input[type="number"] { width: 64px; }
.rb-print-tip { color: #64748b; font-size: 0.8rem; }
.rb-modal-body {
  overflow: auto;
  background: #e2e8f0;
  padding: 16px;
}
.rb-source-hidden {
  position: fixed;
  left: -100000px;
  top: 0;
  visibility: hidden;
  width: 210mm;
}
.rb-paginated-pages,
.rb-plain-preview-list,
.rb-overprint-preview-list {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
}
:deep(.rb-print-preview-page),
.rb-screen-sheet {
  box-shadow: 0 6px 20px rgba(15, 23, 42, 0.16);
}
:deep(.rb-print-preview-page[data-paper="small"] .rb-print-report-area) {
  border-bottom: 1px dashed #94a3b8;
}
:deep(.rb-page-badge) {
  position: absolute;
  right: 8px;
  top: 6px;
  font-size: 11px;
  color: #64748b;
  background: rgba(241, 245, 249, 0.92);
  padding: 2px 8px;
  border-radius: 4px;
}
:deep(.detail-print-title) {
  text-align: center;
  font-size: 16pt;
  font-weight: 700;
  margin: 0 0 4mm;
  color: #000;
}
:deep(.detail-meta-bar) {
  display: flex;
  justify-content: space-between;
  font-size: 9.5pt;
  margin-bottom: 2mm;
  color: #000;
}
:deep(.detail-print-table) {
  width: 100%;
  border-collapse: collapse;
}
:deep(.detail-print-table th),
:deep(.detail-print-table td) {
  border: 1px solid #000;
  padding: 1.6mm 2.2mm;
  font-size: 10.5pt;
  color: #000;
}
:deep(.detail-print-table td.seq) { text-align: center; }
:deep(.detail-print-table td.money) { text-align: right; font-variant-numeric: tabular-nums; }

/* Screen preview styles for Voucher Tab */
.rb-overprint-page {
  width: 230mm;
  height: 132mm;
  position: relative;
  background-color: #fff;
  overflow: hidden;
}
.rb-overprint-field {
  position: absolute;
  color: #0f172a;
  font-weight: 600;
  white-space: nowrap;
  line-height: 1.25;
}
.rb-overprint-field.is-multiline {
  white-space: pre-wrap;
  line-height: 1.35;
}
.rb-plain-a4-page {
  width: 210mm;
  min-height: 296mm;
  box-sizing: border-box;
  padding: 6mm 10mm;
  background: #fff;
  color: #000;
}
.rb-plain-voucher-half {
  height: 136mm;
  box-sizing: border-box;
  padding: 3mm 2mm;
}
.rb-plain-cut-line {
  border-top: 1px dashed #94a3b8;
  margin: 2mm 0;
}
.rb-plain-title-wrap { text-align: center; margin-bottom: 3.5mm; }
.rb-plain-title {
  display: inline-block;
  font-size: 16pt;
  font-weight: 700;
  letter-spacing: 0.12em;
  padding: 0 6mm 1.2mm;
  border-bottom: 3px double #000;
}
.rb-plain-top-meta {
  display: flex;
  justify-content: space-between;
  font-size: 10pt;
  margin-bottom: 1.8mm;
}
.rb-plain-grid { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 10pt; }
.rb-plain-grid th, .rb-plain-grid td { border: 1px solid #000; padding: 1.1mm 2mm; vertical-align: middle; }
.rb-plain-grid th { text-align: center; height: 7.2mm; }
.rb-plain-grid td { height: 7.6mm; }
.rb-plain-amt-cell { display: flex; justify-content: space-between; align-items: center; gap: 3mm; }
.rb-plain-amt-num { font-variant-numeric: tabular-nums; min-width: 28mm; }
.rb-plain-remark-cell { vertical-align: top !important; padding: 2mm !important; font-size: 9.5pt; line-height: 1.45; }
.rb-plain-subjects { margin-top: 2.5mm; white-space: pre-wrap; }
.rb-plain-sign-bar {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  font-size: 10pt;
  margin-top: 2.5mm;
  padding-left: 2mm;
}

.rb-import-stage {
  background: #fff;
  border-radius: 8px;
  padding: 12px;
}
.rb-import-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.85rem;
}
.rb-import-table th, .rb-import-table td {
  border: 1px solid #cbd5e1;
  padding: 6px 8px;
  white-space: nowrap;
}
.rb-import-table th { background: #eaf2ff; font-weight: 600; }

.rb-modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 20px;
  border-top: 1px solid var(--ui-border, #e2e8f0);
  background: #fff;
}
</style>

<style>
.rb-print-host { display: none; }
</style>
