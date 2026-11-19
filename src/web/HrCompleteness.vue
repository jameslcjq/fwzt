<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import DateField from './DateField.vue'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { confirmAction } from './dialog'
import { describeSchoolError, schoolRequest } from './school-api'
import type { RecordKind } from '../shared/profile-fields'

const props = defineProps<{
  schoolUid: string
  canWrite: boolean
  refreshTick?: number
}>()

const emit = defineEmits<{
  expired: []
  'open-person': [payload: { personUid: string; kind?: RecordKind; field?: string }]
  'open-requests': []
  updated: [incompleteCount: number]
}>()

type Preset = 'school' | 'default' | 'basicInfo' | 'staffInfo' | 'assessment' | 'custom'
type Scope = 'active' | 'onDuty' | 'offDuty' | 'all'

interface FieldDef {
  key: string
  label: string
  group: string
  kind: RecordKind
  field: string
  presets: string[]
  conditionHint?: string
  selfEditable: boolean
  batchEditable: boolean
  inputType: 'text' | 'date' | 'select' | 'number'
  options: string[] | null
  custom?: boolean
}

interface SchoolConfig {
  fieldKeys: string[]
  excludeRetired: boolean
  updatedByName: string
  updatedAt: string
}

interface MissingItem {
  key: string
  label: string
  group: string
  kind: RecordKind
  field: string
  reason?: string
  selfEditable: boolean
  pendingApproval?: boolean
}

interface FieldStat {
  key: string
  label: string
  group: string
  kind: RecordKind
  field: string
  conditionHint?: string
  applicableCount: number
  missingCount: number
  missingRate: number
  batchEditable: boolean
  inputType: 'text' | 'date' | 'select' | 'number'
  options: string[] | null
}

interface PersonRow {
  personUid: string
  name: string
  status: string | null
  onDuty: string | null
  postType: string | null
  applicableCount: number
  missingCount: number
  missingFields: MissingItem[]
  hasPendingSelfRequest: boolean
}

interface Summary {
  totalPeople: number
  completePeople: number
  incompletePeople: number
  completenessRate: number
  totalMissingCells: number
}

const preset = ref<Preset>('school')
const scope = ref<Scope>('active')
const customFieldKeys = ref<string[]>([])
const customPickerOpen = ref(false)
const keyword = ref('')
const onlyIncomplete = ref(true)
const selectedFieldKeys = ref<string[]>([])

const busy = ref(false)
const error = ref('')
const notice = ref('')

const catalog = ref<FieldDef[]>([])
const schoolConfig = ref<SchoolConfig | null>(null)
const activeFieldKeys = ref<string[]>([])
const activeTermMissing = ref(false)
const summary = ref<Summary>({
  totalPeople: 0,
  completePeople: 0,
  incompletePeople: 0,
  completenessRate: 100,
  totalMissingCells: 0,
})
const byField = ref<FieldStat[]>([])
const people = ref<PersonRow[]>([])

const presetLabels: { value: Preset; label: string }[] = [
  { value: 'school', label: '本校必查' },
  { value: 'default', label: '系统常用' },
  { value: 'basicInfo', label: '附件1 基本信息表' },
  { value: 'staffInfo', label: '事业单位信息表' },
  { value: 'assessment', label: '附件4 年度考核表' },
  { value: 'custom', label: '临时勾选' },
]

const scopeLabels: { value: Scope; label: string }[] = [
  { value: 'active', label: '在职（不含退休）' },
  { value: 'onDuty', label: '仅在岗' },
  { value: 'offDuty', label: '仅不在岗' },
  { value: 'all', label: '全部在册' },
]

function buildQuery() {
  const params = new URLSearchParams()
  params.set('preset', preset.value)
  params.set('scope', scope.value)
  if (preset.value === 'custom' && customFieldKeys.value.length) {
    params.set('fields', customFieldKeys.value.join(','))
  }
  return params.toString()
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await action()
  } catch (failure) {
    if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) emit('expired')
    else error.value = describeSchoolError(failure)
  } finally {
    busy.value = false
  }
}

async function load() {
  const data = await schoolRequest(props.schoolUid, 'completeness?' + buildQuery())
  if (!isRecord(data)) throw new Error('读取缺漏核查数据失败')
  catalog.value = Array.isArray(data.catalog) ? data.catalog as FieldDef[] : []
  schoolConfig.value = isRecord(data.schoolConfig) ? data.schoolConfig as unknown as SchoolConfig : null
  activeFieldKeys.value = Array.isArray(data.activeFieldKeys) ? data.activeFieldKeys as string[] : []
  activeTermMissing.value = Boolean(data.activeTermMissing)
  if (isRecord(data.summary)) summary.value = data.summary as unknown as Summary
  byField.value = Array.isArray(data.byField) ? data.byField as FieldStat[] : []
  people.value = Array.isArray(data.people) ? data.people as PersonRow[] : []
  // Drop selected field filters that are no longer in the current report
  const valid = new Set(byField.value.map(f => f.key))
  selectedFieldKeys.value = selectedFieldKeys.value.filter(k => valid.has(k))
  emit('updated', summary.value.incompletePeople)
}

watch([preset, scope], () => {
  if (preset.value === 'custom' && !customFieldKeys.value.length) {
    customFieldKeys.value = [...activeFieldKeys.value]
    customPickerOpen.value = true
  }
  void run(load)
})
watch(() => props.refreshTick, () => { void run(load) })

const groupedCatalog = computed(() => {
  const groups = new Map<string, FieldDef[]>()
  for (const item of catalog.value) {
    const list = groups.get(item.group) ?? []
    list.push(item)
    groups.set(item.group, list)
  }
  return [...groups.entries()].map(([group, fields]) => ({ group, fields }))
})

const missingFieldsOnly = computed(() => byField.value.filter(f => f.missingCount > 0))

function toggleFieldFilter(key: string) {
  const idx = selectedFieldKeys.value.indexOf(key)
  if (idx >= 0) selectedFieldKeys.value.splice(idx, 1)
  else selectedFieldKeys.value.push(key)
}

const filteredPeople = computed(() => {
  const q = keyword.value.trim()
  const chosen = new Set(selectedFieldKeys.value)
  return people.value.filter(p => {
    if (onlyIncomplete.value && p.missingCount === 0) return false
    if (chosen.size > 0 && !p.missingFields.some(f => chosen.has(f.key))) return false
    if (q && !p.name.includes(q) && !p.missingFields.some(f => f.label.includes(q))) return false
    return true
  })
})

const singleBatchField = computed<FieldStat | null>(() => {
  if (selectedFieldKeys.value.length !== 1) return null
  const found = byField.value.find(f => f.key === selectedFieldKeys.value[0])
  if (!found || !found.batchEditable || found.missingCount === 0) return null
  return found
})

// ---- School custom checklist config panel ----
const configPanel = reactive({
  open: false,
  keys: [] as string[],
  excludeRetired: true,
})

function openConfigPanel() {
  configPanel.keys = schoolConfig.value?.fieldKeys.length
    ? [...schoolConfig.value.fieldKeys]
    : [...activeFieldKeys.value]
  configPanel.excludeRetired = schoolConfig.value ? schoolConfig.value.excludeRetired : true
  configPanel.open = true
  error.value = ''
}

function toggleConfigKey(key: string) {
  const idx = configPanel.keys.indexOf(key)
  if (idx >= 0) configPanel.keys.splice(idx, 1)
  else configPanel.keys.push(key)
}

function applyPresetToConfig(target: 'default' | 'basicInfo' | 'staffInfo' | 'assessment') {
  configPanel.keys = catalog.value.filter(f => f.presets.includes(target)).map(f => f.key)
}

function saveSchoolConfig() {
  if (!configPanel.keys.length) {
    error.value = '请至少勾选一项必查字段'
    return
  }
  void run(async () => {
    await schoolRequest(props.schoolUid, 'completeness/config', {
      method: 'PUT',
      body: { fieldKeys: configPanel.keys, excludeRetired: configPanel.excludeRetired },
    })
    configPanel.open = false
    preset.value = 'school'
    notice.value = '已保存本校必查字段方案，教师自助端缺项提醒已同步生效。'
    await load()
  })
}

async function resetSchoolConfig() {
  const ok = await confirmAction({
    title: '恢复系统默认必查方案？',
    message: '恢复后本校将沿用系统默认的常用字段清单，教师自助页提醒也会同步恢复。',
    confirm: '确认恢复',
  })
  if (!ok) return
  void run(async () => {
    await schoolRequest(props.schoolUid, 'completeness/config', {
      method: 'PUT',
      body: { reset: true },
    })
    configPanel.open = false
    preset.value = 'school'
    notice.value = '已恢复系统默认必查方案。'
    await load()
  })
}

// ---- Custom temporary field picker ----
function toggleCustomKey(key: string) {
  const idx = customFieldKeys.value.indexOf(key)
  if (idx >= 0) customFieldKeys.value.splice(idx, 1)
  else customFieldKeys.value.push(key)
}

function applyCustomFields() {
  if (!customFieldKeys.value.length) {
    error.value = '请至少勾选一项要核查的字段'
    return
  }
  customPickerOpen.value = false
  preset.value = 'custom'
  void run(load)
}

// ---- Single-field batch quick fill ----
const batchPanel = reactive({
  open: false,
  field: null as FieldStat | null,
  basis: '',
  rows: [] as { personUid: string; name: string; status: string | null; value: string }[],
})

function openBatchFill(field: FieldStat) {
  const missingPeople = people.value.filter(p => p.missingFields.some(f => f.key === field.key))
  batchPanel.field = field
  batchPanel.basis = `缺漏核查快速补录：${field.label}`
  batchPanel.rows = missingPeople.map(p => ({
    personUid: p.personUid,
    name: p.name,
    status: p.status,
    value: '',
  }))
  batchPanel.open = true
  error.value = ''
}

const batchFilledCount = computed(() => batchPanel.rows.filter(r => r.value.trim() !== '').length)

function submitBatchFill() {
  if (!batchPanel.field) return
  const items = batchPanel.rows
    .filter(r => r.value.trim() !== '')
    .map(r => ({ personUid: r.personUid, value: r.value.trim() }))
  if (!items.length) {
    error.value = '请至少填写一位人员的补录内容'
    return
  }
  void run(async () => {
    const res = await schoolRequest(props.schoolUid, 'completeness/batch-fill', {
      method: 'POST',
      body: {
        fieldKey: batchPanel.field!.key,
        basis: batchPanel.basis.trim(),
        items,
      },
    })
    const updated = isRecord(res) && typeof res.updatedCount === 'number' ? res.updatedCount : items.length
    batchPanel.open = false
    notice.value = `已快速补录 ${updated} 位人员的“${batchPanel.field!.label}”，历史版本已留存。`
    await load()
  })
}

// ---- Copy reminder text & Export Excel ----
async function copyReminderText() {
  const targets = filteredPeople.value.filter(p => p.missingCount > 0)
  if (!targets.length) {
    notice.value = '当前筛选范围内没有缺项人员，无需催填。'
    return
  }
  let textOut = ''
  if (selectedFieldKeys.value.length === 1) {
    const f = byField.value.find(item => item.key === selectedFieldKeys.value[0])
    const names = targets.map(p => p.name).join('、')
    textOut = `【档案补充提醒】请以下 ${targets.length} 位老师通过教师自助链接尽快补充“${f?.label ?? '缺失项'}”：\n${names}`
  } else {
    const lines = targets.map(p => {
      const labels = p.missingFields.map(f => (f.reason ? `${f.label}(${f.reason})` : f.label)).join('、')
      return `· ${p.name}（缺${p.missingCount}项）：${labels}`
    })
    textOut = `【人事档案补充提醒】以下 ${targets.length} 位老师档案尚有缺项，请及时通过教师自助链接补充提交：\n${lines.join('\n')}`
  }
  try {
    await navigator.clipboard.writeText(textOut)
    notice.value = `已复制 ${targets.length} 位老师的催填名单（不含敏感证件号/电话），可直接粘贴到工作群。`
  } catch {
    error.value = '浏览器未授予剪贴板权限，请改用“导出缺漏清单”。'
  }
}

async function exportExcel() {
  await run(async () => {
    const response = await fetch(
      `/api/schools/${encodeURIComponent(props.schoolUid)}/completeness/export?${buildQuery()}`,
      { credentials: 'same-origin', cache: 'no-store' },
    )
    if (response.status === 401) { emit('expired'); return }
    if (!response.ok) throw new Error('导出失败，请稍后重试')
    const blob = await response.blob()
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = '人事档案缺漏清单.xlsx'
    link.click()
    URL.revokeObjectURL(url)
    notice.value = '已导出人事档案缺漏清单 Excel。'
  })
}

onMounted(() => { void run(load) })
</script>

<template>
  <section class="comp-wrap" aria-label="档案缺漏核查">
    <p v-if="error && !configPanel.open && !batchPanel.open && !customPickerOpen" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />

    <!-- Top controls -->
    <div class="comp-toolbar">
      <div class="comp-presets" role="group" aria-label="核查口径">
        <button
          v-for="item in presetLabels"
          :key="item.value"
          type="button"
          :class="['comp-pill-btn', preset === item.value ? 'is-active' : '']"
          :disabled="busy"
          @click="preset = item.value; if (item.value === 'custom') customPickerOpen = true"
        >
          {{ item.label }}
          <span v-if="item.value === 'school' && schoolConfig" class="comp-dot" title="已保存本校自定义必查方案" />
        </button>
      </div>

      <div class="comp-right-actions">
        <select v-model="scope" class="comp-select" aria-label="人员范围" :disabled="busy">
          <option v-for="s in scopeLabels" :key="s.value" :value="s.value">{{ s.label }}</option>
        </select>
        <ElButton v-if="canWrite" size="small" plain :disabled="busy" @click="openConfigPanel">
          设置本校必查字段
        </ElButton>
        <ElButton size="small" plain :disabled="busy" @click="copyReminderText">
          复制群催填名单
        </ElButton>
        <ElButton size="small" type="primary" plain :disabled="busy" @click="exportExcel">
          导出缺漏 Excel
        </ElButton>
        <ElButton size="small" text :disabled="busy" @click="run(load)">刷新</ElButton>
      </div>
    </div>

    <p v-if="activeTermMissing" class="comp-warn-banner">
      提示：本校尚未设置当前启用学期，“本学期任教安排”暂未纳入本次缺漏判定。
    </p>
    <p v-if="preset === 'school' && schoolConfig" class="comp-meta-note">
      当前使用本校自定义必查方案（共 {{ activeFieldKeys.length }} 项，由 {{ schoolConfig.updatedByName }} 保存），教师自助查询页已同步按此方案提醒缺项。
    </p>

    <!-- Summary KPI strip -->
    <div class="comp-kpis">
      <div class="comp-kpi">
        <span class="comp-kpi-k">核查人数</span>
        <strong class="comp-kpi-v">{{ summary.totalPeople }}</strong>
      </div>
      <div class="comp-kpi is-ok">
        <span class="comp-kpi-k">资料齐备</span>
        <strong class="comp-kpi-v">{{ summary.completePeople }}</strong>
      </div>
      <div class="comp-kpi" :class="{ 'is-warn': summary.incompletePeople > 0 }">
        <span class="comp-kpi-k">存在缺项</span>
        <strong class="comp-kpi-v">{{ summary.incompletePeople }}</strong>
      </div>
      <div class="comp-kpi">
        <span class="comp-kpi-k">档案完整率</span>
        <strong class="comp-kpi-v">{{ summary.completenessRate }}%</strong>
      </div>
      <div class="comp-kpi">
        <span class="comp-kpi-k">核查字段数</span>
        <strong class="comp-kpi-v">{{ activeFieldKeys.length }}</strong>
      </div>
    </div>

    <!-- By-field missing chips -->
    <div class="comp-card">
      <div class="comp-card-head">
        <div>
          <h3>按字段缺失统计</h3>
          <span class="comp-hint">点击字段筛选缺该项的人员；单选支持快填的字段可直接逐行批量补录</span>
        </div>
        <div class="comp-card-actions">
          <ElButton
            v-if="canWrite && singleBatchField"
            size="small"
            type="primary"
            :disabled="busy"
            @click="openBatchFill(singleBatchField)"
          >
            逐行快速补录“{{ singleBatchField.label }}”（{{ singleBatchField.missingCount }} 人）
          </ElButton>
          <ElButton v-if="selectedFieldKeys.length" size="small" text @click="selectedFieldKeys = []">
            清除字段筛选（已选 {{ selectedFieldKeys.length }}）
          </ElButton>
        </div>
      </div>

      <div v-if="missingFieldsOnly.length" class="comp-field-chips">
        <button
          v-for="f in missingFieldsOnly"
          :key="f.key"
          type="button"
          :class="['comp-field-chip', selectedFieldKeys.includes(f.key) ? 'is-selected' : '']"
          :title="f.conditionHint ? `${f.group} · ${f.conditionHint}（适用 ${f.applicableCount} 人）` : `${f.group}（适用 ${f.applicableCount} 人）`"
          @click="toggleFieldFilter(f.key)"
        >
          <span class="chip-name">{{ f.label }}</span>
          <span class="chip-count">缺 {{ f.missingCount }}</span>
        </button>
      </div>
      <p v-else class="comp-all-ok">当前口径下全部核查字段均已填写齐备！</p>
    </div>

    <!-- By-person missing table -->
    <div class="comp-card">
      <div class="comp-card-head">
        <div class="comp-person-head-left">
          <h3>人员缺漏明细（{{ filteredPeople.length }} 人）</h3>
          <label class="comp-check-inline">
            <input v-model="onlyIncomplete" type="checkbox">
            <span>只看有缺项</span>
          </label>
        </div>
        <ElInput
          v-model="keyword"
          placeholder="搜索姓名或缺失字段"
          clearable
          size="small"
          style="width: 15rem"
        />
      </div>

      <div v-if="filteredPeople.length" class="ui-table-wrap">
        <table class="comp-table">
          <thead>
            <tr>
              <th style="width: 3rem">#</th>
              <th style="width: 6.5rem">姓名</th>
              <th style="width: 7rem">在岗 / 岗位</th>
              <th style="width: 5.5rem" class="num">缺项数</th>
              <th>未填写字段（点击标签直接补填）</th>
              <th style="width: 8.5rem">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(p, idx) in filteredPeople" :key="p.personUid">
              <td>{{ idx + 1 }}</td>
              <td>
                <button type="button" class="name-link" @click="emit('open-person', { personUid: p.personUid })">
                  {{ p.name }}
                </button>
              </td>
              <td class="muted-cell">
                <span>{{ p.onDuty === '否' ? '不在岗' : (p.status || '在职') }}</span>
                <span v-if="p.postType"> · {{ p.postType }}</span>
              </td>
              <td class="num">
                <span :class="['count-badge', p.missingCount === 0 ? 'is-zero' : '']">{{ p.missingCount }}</span>
              </td>
              <td>
                <div v-if="p.missingFields.length" class="missing-tags">
                  <button
                    v-for="m in p.missingFields"
                    :key="m.key"
                    type="button"
                    :class="['missing-tag', m.pendingApproval ? 'is-pending' : '']"
                    :title="m.pendingApproval ? '该教师已通过自助链接提交修改申请，待人事确认' : `点击直接补填 ${p.name} 的${m.label}`"
                    @click="emit('open-person', { personUid: p.personUid, kind: m.kind, field: m.field })"
                  >
                    {{ m.label }}<template v-if="m.reason">（{{ m.reason }}）</template>
                    <em v-if="m.pendingApproval" class="pending-mark">待确认</em>
                  </button>
                </div>
                <span v-else class="ok-text">全部齐备</span>
              </td>
              <td>
                <div class="row-actions">
                  <ElButton size="small" text type="primary" @click="emit('open-person', { personUid: p.personUid })">
                    打开档案
                  </ElButton>
                  <ElButton
                    v-if="p.hasPendingSelfRequest && canWrite"
                    size="small"
                    text
                    type="warning"
                    @click="emit('open-requests')"
                  >
                    审核自助
                  </ElButton>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="comp-empty">
        {{ people.length ? '当前筛选条件下没有匹配的人员。' : '本校暂无符合范围的在册人员。' }}
      </div>
    </div>

    <!-- School checklist config side panel -->
    <SidePanel
      v-if="configPanel.open"
      title="设置本校必查字段方案"
      wide
      @close="configPanel.open = false"
    >
      <p class="comp-meta-note" style="margin-bottom: 0.5rem">保存后作为本校“缺漏核查”默认方案，并同步用于教师自助查询页的缺项提醒。</p>
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <div class="cfg-quick-bar">
        <span>快捷套用：</span>
        <ElButton size="small" text type="primary" @click="applyPresetToConfig('default')">系统常用</ElButton>
        <ElButton size="small" text type="primary" @click="applyPresetToConfig('basicInfo')">附件1</ElButton>
        <ElButton size="small" text type="primary" @click="applyPresetToConfig('staffInfo')">事业单位信息表</ElButton>
        <ElButton size="small" text type="primary" @click="applyPresetToConfig('assessment')">附件4</ElButton>
      </div>
      <label class="comp-check-inline" style="margin: 0.5rem 0">
        <input v-model="configPanel.excludeRetired" type="checkbox">
        <span>默认排除已退休人员</span>
      </label>
      <div class="cfg-groups">
        <div v-for="g in groupedCatalog" :key="g.group" class="cfg-group">
          <h4>{{ g.group }}</h4>
          <div class="cfg-grid">
            <label v-for="f in g.fields" :key="f.key" class="cfg-item" :title="f.conditionHint || ''">
              <input type="checkbox" :checked="configPanel.keys.includes(f.key)" @change="toggleConfigKey(f.key)">
              <span>{{ f.label }}<small v-if="f.conditionHint">（{{ f.conditionHint }}）</small></span>
            </label>
          </div>
        </div>
      </div>
      <template #footer>
        <ElButton type="primary" :disabled="busy" @click="saveSchoolConfig">保存本校方案（已选 {{ configPanel.keys.length }} 项）</ElButton>
        <ElButton v-if="schoolConfig" :disabled="busy" @click="resetSchoolConfig">恢复系统默认</ElButton>
        <ElButton :disabled="busy" @click="configPanel.open = false">取消</ElButton>
      </template>
    </SidePanel>

    <!-- Temporary custom field picker side panel -->
    <SidePanel
      v-if="customPickerOpen"
      title="临时勾选本次核查字段"
      wide
      @close="customPickerOpen = false"
    >
      <p class="comp-meta-note" style="margin-bottom: 0.5rem">仅用于本次临时筛查，不影响本校保存的必查方案。</p>
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <div class="cfg-groups">
        <div v-for="g in groupedCatalog" :key="g.group" class="cfg-group">
          <h4>{{ g.group }}</h4>
          <div class="cfg-grid">
            <label v-for="f in g.fields" :key="f.key" class="cfg-item">
              <input type="checkbox" :checked="customFieldKeys.includes(f.key)" @change="toggleCustomKey(f.key)">
              <span>{{ f.label }}</span>
            </label>
          </div>
        </div>
      </div>
      <template #footer>
        <ElButton type="primary" :disabled="busy" @click="applyCustomFields">按所选 {{ customFieldKeys.length }} 项核查</ElButton>
        <ElButton :disabled="busy" @click="customPickerOpen = false">取消</ElButton>
      </template>
    </SidePanel>

    <!-- Single-field quick batch fill side panel -->
    <SidePanel
      v-if="batchPanel.open"
      :title="`逐行快速补录：${batchPanel.field?.label ?? ''}`"
      @close="batchPanel.open = false"
    >
      <p class="comp-meta-note" style="margin-bottom: 0.5rem">只填需要补充的人员，留空的行会跳过；保存后逐条留存档案修改历史。</p>
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <div class="ui-field" style="margin-bottom: 0.75rem">
        <label for="bf-basis">修改依据/说明</label>
        <ElInput id="bf-basis" v-model="batchPanel.basis" :disabled="busy" />
      </div>
      <div class="bf-list">
        <div v-for="row in batchPanel.rows" :key="row.personUid" class="bf-row">
          <div class="bf-name">
            <strong>{{ row.name }}</strong>
            <small v-if="row.status">{{ row.status }}</small>
          </div>
          <div class="bf-input">
            <select
              v-if="batchPanel.field?.inputType === 'select' && batchPanel.field.options"
              v-model="row.value"
              class="comp-select-full"
              :disabled="busy"
            >
              <option value="">（留空跳过）</option>
              <option v-for="opt in batchPanel.field.options" :key="opt" :value="opt">{{ opt }}</option>
            </select>
            <DateField
              v-else-if="batchPanel.field?.inputType === 'date'"
              :id="'bf-' + row.personUid"
              v-model="row.value"
              :disabled="busy"
            />
            <ElInput
              v-else
              v-model="row.value"
              :type="batchPanel.field?.inputType === 'number' ? 'number' : 'text'"
              placeholder="留空则跳过"
              :disabled="busy"
            />
          </div>
        </div>
      </div>
      <template #footer>
        <ElButton type="primary" :disabled="busy || batchFilledCount === 0" @click="submitBatchFill">
          保存已填的 {{ batchFilledCount }} 人
        </ElButton>
        <ElButton :disabled="busy" @click="batchPanel.open = false">取消</ElButton>
      </template>
    </SidePanel>
  </section>
</template>

<style scoped>
.comp-wrap { display: grid; gap: 0.75rem; }
.comp-toolbar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.5rem 0.75rem; padding: 0.65rem 0.85rem; background: #fff; border: 1px solid var(--ui-border, #e5e7eb); border-radius: 8px; }
.comp-presets { display: flex; flex-wrap: wrap; gap: 0.35rem; }
.comp-pill-btn { border: 1px solid var(--ui-border, #d1d5db); background: #fff; color: #374151; border-radius: 6px; padding: 0.32rem 0.7rem; font: inherit; font-size: 0.85rem; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; }
.comp-pill-btn:hover { border-color: var(--ui-brand, #2f54eb); color: var(--ui-brand, #2f54eb); }
.comp-pill-btn.is-active { background: #eff6ff; border-color: var(--ui-brand, #2f54eb); color: var(--ui-brand, #1d4ed8); font-weight: 600; }
.comp-dot { width: 6px; height: 6px; border-radius: 50%; background: #059669; }
.comp-right-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem; }
.comp-select { min-height: 30px; padding: 0.2rem 0.5rem; font: inherit; font-size: 0.84rem; border: 1px solid var(--ui-border-strong, #d1d5db); border-radius: 5px; background: #fff; }
.comp-select-full { width: 100%; min-height: 34px; padding: 0.25rem 0.5rem; font: inherit; border: 1px solid var(--ui-border-strong, #d1d5db); border-radius: 5px; background: #fff; }
.comp-warn-banner { margin: 0; padding: 0.5rem 0.75rem; background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px; color: #92400e; font-size: 0.84rem; }
.comp-meta-note { margin: 0; color: var(--ui-text-3, #6b7280); font-size: 0.82rem; }

.comp-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); gap: 0.6rem; }
.comp-kpi { background: #fff; border: 1px solid var(--ui-border, #e5e7eb); border-radius: 8px; padding: 0.65rem 0.85rem; display: grid; gap: 0.2rem; }
.comp-kpi-k { font-size: 0.78rem; color: #6b7280; }
.comp-kpi-v { font-size: 1.35rem; font-weight: 700; color: #111827; font-variant-numeric: tabular-nums; }
.comp-kpi.is-ok .comp-kpi-v { color: #047857; }
.comp-kpi.is-warn .comp-kpi-v { color: #b91c1c; }

.comp-card { background: #fff; border: 1px solid var(--ui-border, #e5e7eb); border-radius: 8px; padding: 0.85rem 1rem; display: grid; gap: 0.65rem; }
.comp-card-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.5rem; }
.comp-card-head h3 { margin: 0; font-size: 0.95rem; color: #111827; }
.comp-hint { font-size: 0.8rem; color: #6b7280; }
.comp-card-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center; }

.comp-field-chips { display: flex; flex-wrap: wrap; gap: 0.45rem; }
.comp-field-chip { border: 1px solid #e5e7eb; background: #f9fafb; color: #1f2937; border-radius: 999px; padding: 0.3rem 0.7rem; font: inherit; font-size: 0.83rem; cursor: pointer; display: inline-flex; align-items: center; gap: 0.4rem; transition: all .15s; }
.comp-field-chip:hover { border-color: #2f54eb; background: #eff6ff; }
.comp-field-chip.is-selected { background: #1d4ed8; border-color: #1d4ed8; color: #fff; }
.chip-count { font-size: 0.76rem; padding: 1px 6px; border-radius: 999px; background: #fee2e2; color: #b91c1c; font-weight: 600; }
.comp-field-chip.is-selected .chip-count { background: rgba(255, 255, 255, .22); color: #fff; }
.comp-all-ok { margin: 0; color: #047857; font-size: 0.9rem; font-weight: 500; }

.comp-person-head-left { display: flex; align-items: center; gap: 0.85rem; flex-wrap: wrap; }
.comp-check-inline { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.85rem; color: #374151; cursor: pointer; }

.comp-table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
.comp-table th, .comp-table td { padding: 0.55rem 0.6rem; border-bottom: 1px solid #f0f2f5; text-align: left; vertical-align: top; }
.comp-table th { background: #f9fafb; font-weight: 600; color: #4b5563; font-size: 0.8rem; }
.comp-table .num { text-align: right; font-variant-numeric: tabular-nums; }
.name-link { border: 0; background: none; padding: 0; font: inherit; font-weight: 600; color: #1d4ed8; cursor: pointer; text-align: left; }
.name-link:hover { text-decoration: underline; }
.muted-cell { color: #6b7280; font-size: 0.82rem; white-space: nowrap; }
.count-badge { display: inline-block; min-width: 1.6rem; text-align: center; padding: 1px 6px; border-radius: 999px; font-weight: 600; font-size: 0.78rem; background: #fee2e2; color: #b91c1c; }
.count-badge.is-zero { background: #d1fae5; color: #047857; }
.missing-tags { display: flex; flex-wrap: wrap; gap: 0.35rem; }
.missing-tag { border: 1px solid #fecaca; background: #fef2f2; color: #991b1b; border-radius: 4px; padding: 2px 7px; font: inherit; font-size: 0.78rem; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; }
.missing-tag:hover { background: #fee2e2; border-color: #f87171; }
.missing-tag.is-pending { border-color: #fde68a; background: #fffbeb; color: #92400e; }
.pending-mark { font-style: normal; font-size: 0.7rem; background: #fef3c7; border-radius: 3px; padding: 0 4px; }
.ok-text { color: #047857; font-size: 0.82rem; }
.row-actions { display: flex; gap: 2px; flex-wrap: wrap; }
.comp-empty { padding: 1.5rem; text-align: center; color: #6b7280; font-size: 0.88rem; }

.cfg-quick-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 0.3rem; font-size: 0.84rem; color: #4b5563; }
.cfg-groups { display: grid; gap: 0.85rem; }
.cfg-group h4 { margin: 0 0 0.35rem; font-size: 0.85rem; color: #374151; border-bottom: 1px solid #f3f4f6; padding-bottom: 0.2rem; }
.cfg-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(12rem, 1fr)); gap: 0.35rem 0.65rem; }
.cfg-item { display: flex; align-items: flex-start; gap: 0.35rem; font-size: 0.84rem; color: #1f2937; cursor: pointer; }
.cfg-item small { color: #6b7280; }

.bf-list { display: grid; gap: 0.55rem; }
.bf-row { display: grid; grid-template-columns: 7rem minmax(0, 1fr); gap: 0.6rem; align-items: center; padding: 0.35rem 0; border-bottom: 1px solid #f3f4f6; }
.bf-name { display: grid; }
.bf-name small { color: #6b7280; font-size: 0.75rem; }
</style>
