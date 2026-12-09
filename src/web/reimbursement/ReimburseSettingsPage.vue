<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, nextTick, onMounted, reactive, ref } from 'vue'
import { isRecord } from '../api'
import { confirmAction } from '../dialog'
import QrCodeBox from '../QrCodeBox.vue'
import { describeSchoolError, schoolRequest } from '../school-api'
import { fitElementTextToBox } from '../template-text-fit'
import ToastNotice from '../ToastNotice.vue'
import TravelPrintToolbar from '../TravelPrintToolbar.vue'
import VoucherTemplateEditor from './VoucherTemplateEditor.vue'
import {
  emptyVoucherFieldTemplate,
  parseVoucherFieldTemplate,
  reimburseRequest,
  reimbursementVoucherTemplateItems,
  VOUCHER_SAMPLE_FIELD_VALUES,
  voucherFieldBaseFontPt,
  voucherFieldWraps,
  voucherTemplateItemStyle,
  type VoucherFieldTemplate,
} from './reimburse-api'
import {
  defaultDetailPrintLayout,
  PRINT_FONT_OPTIONS,
  resolveFontCss,
  type ReimburseDetailPrintLayout,
} from './reimburse-report-preview'

const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()

type SettingsTab = 'reimburse' | 'travel-print' | 'travel-basic'
type VoucherMode = 'overprint-sheet' | 'overprint-a4-rot' | 'plain-a4-continuous'

interface VoucherPrintConfig {
  mode: VoucherMode
  fontFamily: string
  offsetXmm: number
  offsetYmm: number
  title: string
}

const activeTab = ref<SettingsTab>('reimburse')
const busy = ref(false)
const error = ref('')
const notice = ref('')

// Permissions
const isLedger = computed(() =>
  props.roles.includes('school_ledger') ||
  props.roles.includes('school_invoice') ||
  props.roles.includes('school_travel'),
)
const isCashier = computed(() =>
  props.roles.includes('school_cashier') || props.roles.includes('school_travel'),
)
const canWriteReimburse = computed(() => !props.readOnly && isLedger.value)
const canWriteTravelPrint = computed(() => !props.readOnly && (isCashier.value || isLedger.value))
const canWriteTravelBasic = computed(() => !props.readOnly && isCashier.value)

// ---- Reimbursement Print & Voucher Template State ----
const detailLayout = reactive<ReimburseDetailPrintLayout>(defaultDetailPrintLayout('a4'))
const voucherConfig = reactive<VoucherPrintConfig>({
  mode: 'plain-a4-continuous',
  fontFamily: 'SimSun',
  offsetXmm: 0,
  offsetYmm: 0,
  title: '报销凭证汇总表',
})
const voucherFieldTemplate = ref<VoucherFieldTemplate>(emptyVoucherFieldTemplate())
const voucherTemplateEditorOpen = ref(false)
const printHtml = ref('')
const samplePrintHostRef = ref<HTMLElement | null>(null)

// ---- Travel Print & Basic Settings State ----
const travelAvailable = ref(true)
const travelSettings = ref<Record<string, string>>({})
const qrSlug = ref('')
const travelForm = reactive({
  defaultTransport: '',
  defaultAllowanceStandard: '',
  approverName: '',
  handlerName: '',
  reimbursementSubject: '',
})
const registerLink = computed(() =>
  qrSlug.value ? window.location.origin + '/travel/register?s=' + qrSlug.value : '',
)

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await action()
  } catch (failure) {
    if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) {
      emit('expired')
    } else {
      error.value = describeSchoolError(failure)
    }
  } finally {
    busy.value = false
  }
}

async function loadReimburseSettings() {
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
    voucherFieldTemplate.value = parseVoucherFieldTemplate(saved.voucherFieldTemplate)
  } catch (failure) {
    if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) {
      emit('expired')
      return
    }
    error.value = describeSchoolError(failure)
  }
}

async function loadTravelSettings() {
  try {
    const data = await schoolRequest(props.schoolUid, 'travel/settings')
    if (!isRecord(data) || !isRecord(data.settings) || typeof data.qrSlug !== 'string') {
      travelAvailable.value = false
      return
    }
    travelAvailable.value = true
    travelSettings.value = data.settings as Record<string, string>
    qrSlug.value = data.qrSlug
    Object.assign(travelForm, {
      defaultTransport: travelSettings.value.defaultTransport ?? '',
      defaultAllowanceStandard: travelSettings.value.defaultAllowanceStandard ?? '',
      approverName: travelSettings.value.approverName ?? '',
      handlerName: travelSettings.value.handlerName ?? '',
      reimbursementSubject: travelSettings.value.reimbursementSubject ?? '',
    })
  } catch (failure) {
    if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) {
      emit('expired')
      return
    }
    travelAvailable.value = false
  }
}

function saveDetailLayout() {
  void run(async () => {
    await reimburseRequest(props.schoolUid, 'settings', {
      method: 'PUT',
      body: { detailReportLayout: JSON.stringify(detailLayout) },
    })
    notice.value = '报账明细表打印设置已保存。'
  })
}

function resetDetailLayout() {
  Object.assign(detailLayout, defaultDetailPrintLayout(detailLayout.paper))
  saveDetailLayout()
}

function saveVoucherConfig() {
  void run(async () => {
    await reimburseRequest(props.schoolUid, 'settings', {
      method: 'PUT',
      body: { voucherPrintLayout: JSON.stringify(voucherConfig) },
    })
    notice.value = '报销凭证打印设置已保存。'
  })
}

function resetVoucherOffset() {
  voucherConfig.offsetXmm = 0
  voucherConfig.offsetYmm = 0
  voucherConfig.fontFamily = 'SimSun'
  if (!voucherConfig.title.trim()) voucherConfig.title = '报销凭证汇总表'
  saveVoucherConfig()
}

async function saveVoucherFieldTemplate(tpl: VoucherFieldTemplate) {
  await reimburseRequest(props.schoolUid, 'settings', {
    method: 'PUT',
    body: { voucherFieldTemplate: JSON.stringify(tpl) },
  })
  voucherFieldTemplate.value = parseVoucherFieldTemplate(tpl)
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function triggerVoucherSamplePrint(pageCssRule: string, extraCss: string): Promise<void> {
  const style = document.createElement('style')
  style.id = 'reimburse-settings-sample-print-style'
  style.textContent = `
.rb-settings-print-host .rb-overprint-page {
  width: 230mm;
  height: 132mm;
  position: relative;
  overflow: hidden;
  background: #fff;
  color: #000;
}
.rb-settings-print-host .rb-overprint-field {
  position: absolute;
  color: #000;
  white-space: nowrap;
  line-height: 1.25;
}
.rb-settings-print-host .rb-overprint-field.is-multiline {
  white-space: pre-wrap;
  line-height: 1.35;
}
@media print {
  @page { ${pageCssRule} }
  body * { visibility: hidden !important; }
  .rb-settings-print-host, .rb-settings-print-host * { visibility: visible !important; }
  .rb-settings-print-host {
    position: absolute !important;
    left: 0 !important;
    top: 0 !important;
    width: 100% !important;
    display: block !important;
    background: #fff !important;
    color: #000 !important;
    z-index: 999999 !important;
  }
  ${extraCss}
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

async function printVoucherTemplateSample(tpl: VoucherFieldTemplate) {
  const fontCss = resolveFontCss(voucherConfig.fontFamily)
  const fieldsHtml = reimbursementVoucherTemplateItems
    .map(item => {
      const adj = tpl.fields[item.id]
      const style = voucherTemplateItemStyle(item, adj)
      const wraps = voucherFieldWraps(item, adj)
      const css = [
        `left:${style.left}`,
        `top:${style.top}`,
        `width:${style.width}`,
        `height:${style.height}`,
        `font-size:${style.fontSize}`,
        `text-align:${style.textAlign}`,
        `white-space:${wraps ? 'pre-wrap' : 'nowrap'}`,
        wraps ? 'word-break:break-word;overflow-wrap:anywhere' : '',
        `line-height:${wraps ? 1.3 : 1.25}`,
        'overflow:hidden',
      ].filter(Boolean).join(';')
      const cls = wraps ? 'rb-overprint-field is-multiline' : 'rb-overprint-field'
      const text = escapeHtml(VOUCHER_SAMPLE_FIELD_VALUES[item.id] || item.field)
      return `<span data-field-id="${item.id}" class="${cls}" style="${css}">${text}</span>`
    })
    .join('')
  printHtml.value = `<div class="rb-overprint-page" style="font-family:${escapeHtml(fontCss)}">${fieldsHtml}</div>`
  await nextTick()
  const host = samplePrintHostRef.value
  if (host) {
    host.classList.add('rb-measuring')
    try {
      if (document.fonts?.ready) await document.fonts.ready
      const itemMap = new Map(reimbursementVoucherTemplateItems.map(item => [item.id, item]))
      for (const el of host.querySelectorAll<HTMLElement>('.rb-overprint-field[data-field-id]')) {
        const id = el.getAttribute('data-field-id') || ''
        const item = itemMap.get(id)
        if (!item) continue
        const adj = tpl.fields[id]
        fitElementTextToBox(el, voucherFieldBaseFontPt(item, adj), { wrap: voucherFieldWraps(item, adj) })
      }
    } finally {
      host.classList.remove('rb-measuring')
    }
  }
  if (voucherConfig.mode === 'overprint-a4-rot') {
    await triggerVoucherSamplePrint(
      'size: 210mm 297mm; margin: 0;',
      `.rb-overprint-page {
        background-image: none !important;
        font-family: ${fontCss};
        transform-origin: top left;
        transform: translate(${voucherConfig.offsetXmm}mm, ${voucherConfig.offsetYmm}mm) translateX(132mm) rotate(90deg);
      }`,
    )
  } else {
    await triggerVoucherSamplePrint(
      'margin: 0;',
      `.rb-overprint-page { background-image: none !important; transform: translate(${voucherConfig.offsetXmm}mm, ${voucherConfig.offsetYmm}mm); font-family: ${fontCss}; }`,
    )
  }
}

async function saveTravelPrintServerSettings(patch: Record<string, string>) {
  await schoolRequest(props.schoolUid, 'travel/settings', { method: 'PUT', body: patch })
  await loadTravelSettings()
}

function saveTravelBasicSettings() {
  void run(async () => {
    await schoolRequest(props.schoolUid, 'travel/settings', { method: 'PUT', body: { ...travelForm } })
    notice.value = '差旅默认设置已保存。'
    await loadTravelSettings()
  })
}

async function copyRegisterLink() {
  if (!registerLink.value) return
  try {
    await navigator.clipboard.writeText(registerLink.value)
    notice.value = '已复制差旅扫码登记链接。'
  } catch {
    notice.value = '请选中链接框中的地址复制。'
  }
}

async function resetQr() {
  const ok = await confirmAction({
    title: '重置扫码登记二维码？',
    message: '重置后，已经印出去或发出去的旧二维码立即失效，需要换用新二维码。',
    confirm: '重置二维码',
    danger: true,
  })
  if (!ok) return
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'travel/qr/reset', { method: 'POST', body: {} })
    if (!isRecord(data) || typeof data.qrSlug !== 'string') throw new Error('Unexpected reset response')
    qrSlug.value = data.qrSlug
    notice.value = '二维码链接已重置。'
  })
}

onMounted(() => {
  void Promise.all([loadReimburseSettings(), loadTravelSettings()])
})
</script>

<template>
  <section class="rb-settings-page" aria-label="报账与差旅设置">
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />

    <div class="settings-tabs" role="tablist">
      <button
        type="button"
        role="tab"
        class="settings-tab"
        :class="{ active: activeTab === 'reimburse' }"
        :aria-selected="activeTab === 'reimburse'"
        @click="activeTab = 'reimburse'"
      >报账打印与凭证模板</button>
      <button
        type="button"
        role="tab"
        class="settings-tab"
        :class="{ active: activeTab === 'travel-print' }"
        :aria-selected="activeTab === 'travel-print'"
        @click="activeTab = 'travel-print'"
      >差旅打印与四联单模板</button>
      <button
        type="button"
        role="tab"
        class="settings-tab"
        :class="{ active: activeTab === 'travel-basic' }"
        :aria-selected="activeTab === 'travel-basic'"
        @click="activeTab = 'travel-basic'"
      >差旅默认设置与二维码</button>
    </div>

    <!-- Tab 1: Reimbursement Print Settings & Voucher Template -->
    <div v-if="activeTab === 'reimburse'" class="settings-stack">
      <p v-if="!canWriteReimburse" class="settings-tip">当前账号为只读查看模式；报账打印设置与凭证模板由总账岗维护。</p>

      <section class="ui-panel settings-card">
        <div class="card-head">
          <div>
            <h3>报销凭证汇总表（打印设置与模板编辑）</h3>
            <p class="settings-tip">用于控制「报销凭证」的打印方式、整体偏移，并可拖拽微调 230×132mm 预印凭证纸套打的每个字段位置。</p>
          </div>
          <ElButton
            v-if="canWriteReimburse"
            type="primary"
            plain
            @click="voucherTemplateEditorOpen = true"
          >编辑报销凭证模板</ElButton>
        </div>

        <div class="form-grid">
          <label class="field-item field-wide">
            <span>打印方式</span>
            <select v-model="voucherConfig.mode" :disabled="!canWriteReimburse || busy">
              <option value="plain-a4-continuous">A4 白纸连框线全打（普通激光机 · 可一页双联连打）</option>
              <option value="overprint-sheet">预印凭证纸套打 · 单据纸（针式机 230×132mm）</option>
              <option value="overprint-a4-rot">预印凭证纸套打 · A4 竖塞自动转 90°（激光机手动槽）</option>
            </select>
          </label>
          <label v-if="voucherConfig.mode === 'plain-a4-continuous'" class="field-item field-wide">
            <span>白纸单据标题</span>
            <ElInput v-model="voucherConfig.title" :disabled="!canWriteReimburse || busy" />
          </label>
          <label class="field-item">
            <span>字体</span>
            <select v-model="voucherConfig.fontFamily" :disabled="!canWriteReimburse || busy">
              <option v-for="f in PRINT_FONT_OPTIONS" :key="f.value" :value="f.value">{{ f.label }}</option>
            </select>
          </label>
          <label class="field-item">
            <span>左右偏移 mm</span>
            <input v-model.number="voucherConfig.offsetXmm" type="number" min="-45" max="45" step="0.5" :disabled="!canWriteReimburse || busy">
          </label>
          <label class="field-item">
            <span>上下偏移 mm</span>
            <input v-model.number="voucherConfig.offsetYmm" type="number" min="-45" max="45" step="0.5" :disabled="!canWriteReimburse || busy">
          </label>
        </div>

        <div v-if="canWriteReimburse" class="card-actions">
          <ElButton type="primary" :disabled="busy" @click="saveVoucherConfig">保存凭证打印设置</ElButton>
          <ElButton :disabled="busy" @click="resetVoucherOffset">恢复默认偏移</ElButton>
        </div>
      </section>

      <section class="ui-panel settings-card">
        <div class="card-head">
          <div>
            <h3>报账明细表（打印设置）</h3>
            <p class="settings-tip">浏览器打印弹窗中请将「边距」设为「无」、「缩放」设为「100%」。</p>
          </div>
        </div>

        <div class="form-grid">
          <label class="field-item field-wide">
            <span>纸张规格</span>
            <select v-model="detailLayout.paper" :disabled="!canWriteReimburse || busy">
              <option value="a4">A4（整张 210×297mm）</option>
              <option value="small">小纸张（A4 顶部 210×130mm 裁剪）</option>
            </select>
          </label>
          <label class="field-item">
            <span>字体</span>
            <select v-model="detailLayout.fontFamily" :disabled="!canWriteReimburse || busy">
              <option v-for="f in PRINT_FONT_OPTIONS" :key="f.value" :value="f.value">{{ f.label }}</option>
            </select>
          </label>
          <label class="field-item">
            <span>缩放 %</span>
            <input v-model.number="detailLayout.scalePercent" type="number" min="50" max="160" step="1" :disabled="!canWriteReimburse || busy">
          </label>
          <label class="field-item">
            <span>左右偏移 mm</span>
            <input v-model.number="detailLayout.offsetXmm" type="number" min="-30" max="30" step="0.5" :disabled="!canWriteReimburse || busy">
          </label>
          <label class="field-item">
            <span>上下偏移 mm</span>
            <input v-model.number="detailLayout.offsetYmm" type="number" min="-30" max="30" step="0.5" :disabled="!canWriteReimburse || busy">
          </label>
          <label class="field-item">
            <span>上下边距 mm</span>
            <input v-model.number="detailLayout.marginTopBottomMm" type="number" min="0" max="40" step="1" :disabled="!canWriteReimburse || busy">
          </label>
          <label class="field-item">
            <span>左右边距 mm</span>
            <input v-model.number="detailLayout.marginSideMm" type="number" min="0" max="40" step="1" :disabled="!canWriteReimburse || busy">
          </label>
        </div>

        <div v-if="canWriteReimburse" class="card-actions">
          <ElButton type="primary" :disabled="busy" @click="saveDetailLayout">保存明细打印设置</ElButton>
          <ElButton :disabled="busy" @click="resetDetailLayout">恢复默认</ElButton>
        </div>
      </section>
    </div>

    <!-- Tab 2: Travel Print Settings & 4-Form Template Editor -->
    <div v-else-if="activeTab === 'travel-print'" class="settings-stack">
      <p v-if="!travelAvailable" class="settings-tip">本校暂未开通差旅模块，无法配置差旅单据打印模板。</p>
      <template v-else>
        <section class="ui-panel settings-card">
          <div class="card-head">
            <div>
              <h3>差旅四张单据模板与打印设置</h3>
              <p class="settings-tip">可调整出差登记单、差旅费报销单、学校报销单、财务支出审核监督表的字段位置、纸张类型与整体偏移。</p>
            </div>
          </div>
          <TravelPrintToolbar
            mode="settings"
            :school-uid="schoolUid"
            :school-settings="travelSettings"
            :selected-count="0"
            :can-write="canWriteTravelPrint"
            :load-selected="async () => []"
            :save-server-settings="saveTravelPrintServerSettings"
            @notice="msg => { notice = msg }"
            @error="msg => { error = msg }"
          />
        </section>
      </template>
    </div>

    <!-- Tab 3: Travel Basic Defaults & Teacher QR Code -->
    <div v-else class="settings-stack">
      <p v-if="!travelAvailable" class="settings-tip">本校暂未开通差旅模块，无法配置差旅默认参数与扫码二维码。</p>
      <template v-else>
        <section class="ui-panel settings-card">
          <div class="card-head">
            <div>
              <h3>本校差旅默认参数</h3>
              <p class="settings-tip">用于教师扫码登记时的默认值以及差旅报销单的默认审批人、经办人和会计科目。</p>
            </div>
          </div>
          <p v-if="!canWriteTravelBasic" class="settings-tip">差旅默认参数与二维码重置由现金岗维护。</p>
          <div class="form-grid">
            <label class="field-item">
              <span>默认交通工具</span>
              <ElInput v-model="travelForm.defaultTransport" :disabled="!canWriteTravelBasic || busy" />
            </label>
            <label class="field-item">
              <span>默认补助标准（元/天）</span>
              <ElInput v-model="travelForm.defaultAllowanceStandard" type="number" min="0" :disabled="!canWriteTravelBasic || busy" />
            </label>
            <label class="field-item">
              <span>审批人</span>
              <ElInput v-model="travelForm.approverName" :disabled="!canWriteTravelBasic || busy" />
            </label>
            <label class="field-item">
              <span>经办人</span>
              <ElInput v-model="travelForm.handlerName" :disabled="!canWriteTravelBasic || busy" />
            </label>
            <label class="field-item">
              <span>报销内容（会计科目）</span>
              <ElInput v-model="travelForm.reimbursementSubject" placeholder="如：差旅费" :disabled="!canWriteTravelBasic || busy" />
            </label>
          </div>
          <div v-if="canWriteTravelBasic" class="card-actions">
            <ElButton type="primary" :disabled="busy" @click="saveTravelBasicSettings">保存差旅设置</ElButton>
          </div>
        </section>

        <section class="ui-panel settings-card">
          <div class="card-head">
            <div>
              <h3>教师差旅扫码登记二维码</h3>
              <p class="settings-tip">可下载打印张贴在财务室，教师微信扫码即可填写差旅登记。</p>
            </div>
          </div>
          <QrCodeBox
            :url="registerLink"
            caption="教师扫码即可填写差旅登记表"
            download-name="差旅扫码登记二维码"
          />
          <div class="field-item">
            <span>教师扫码登记链接</span>
            <ElInput :model-value="registerLink" readonly />
          </div>
          <div class="card-actions">
            <ElButton type="primary" :disabled="!registerLink" @click="copyRegisterLink">复制链接</ElButton>
            <ElButton v-if="canWriteTravelBasic" :disabled="busy" @click="resetQr">重置二维码链接</ElButton>
          </div>
        </section>
      </template>
    </div>

    <VoucherTemplateEditor
      v-model="voucherTemplateEditorOpen"
      :template="voucherFieldTemplate"
      :font-css="resolveFontCss(voucherConfig.fontFamily)"
      :save="saveVoucherFieldTemplate"
      :print-sample="printVoucherTemplateSample"
    />

    <Teleport to="body">
      <div ref="samplePrintHostRef" class="rb-settings-print-host" v-html="printHtml"></div>
    </Teleport>
  </section>
</template>

<style scoped>
.rb-settings-page { display: grid; gap: 1rem; max-width: 66rem; }
.settings-tabs {
  display: inline-flex;
  flex-wrap: wrap;
  border: 1px solid var(--ui-border-strong, #cbd5e1);
  border-radius: 8px;
  overflow: hidden;
  justify-self: start;
  background: #fff;
}
.settings-tab {
  border: 0;
  background: transparent;
  padding: 8px 16px;
  font: inherit;
  font-size: 0.9rem;
  cursor: pointer;
  color: var(--ui-text, #1e293b);
}
.settings-tab + .settings-tab { border-left: 1px solid var(--ui-border-strong, #cbd5e1); }
.settings-tab.active { background: var(--ui-brand, #1f5f99); color: #fff; font-weight: 600; }
.settings-stack { display: grid; gap: 1rem; }
.settings-card { padding: 1.1rem 1.25rem; display: grid; gap: 0.9rem; }
.card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 1rem; flex-wrap: wrap; }
.card-head h3 { margin: 0 0 0.25rem; font-size: 1rem; }
.settings-tip { margin: 0; font-size: 0.85rem; color: var(--ui-text-3, #64748b); line-height: 1.5; }
.form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 0.85rem 1rem;
  align-items: end;
}
.field-item { display: grid; gap: 0.35rem; font-size: 0.88rem; }
.field-item > span { color: var(--ui-text-2, #334155); font-weight: 500; }
.field-wide { grid-column: span 2; }
.field-item select,
.field-item input[type='number'] {
  height: 36px;
  padding: 0 0.6rem;
  border: 1px solid var(--ui-border-strong, #cbd5e1);
  border-radius: 6px;
  font: inherit;
  background: #fff;
}
.card-actions { display: flex; flex-wrap: wrap; gap: 0.6rem; }
.card-actions :deep(.el-button) { margin-left: 0; }
@media (max-width: 680px) {
  .field-wide { grid-column: span 1; }
}
</style>

<style>
.rb-settings-print-host { display: none; }
.rb-settings-print-host.rb-measuring {
  display: block !important;
  position: fixed;
  left: -10000px;
  top: 0;
  visibility: hidden;
  pointer-events: none;
}
</style>
