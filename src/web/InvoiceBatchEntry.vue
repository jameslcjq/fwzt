<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, reactive, ref, watch } from 'vue'
import { isRecord } from './api'
import { confirmAction } from './dialog'

export interface BatchSubject {
  name: string
  default_summary: string | null
}
export interface BatchPayee {
  payee_name: string
  payee_bank: string
  payee_account: string
}
export interface BatchInitial {
  payee_type?: string
  payee_name?: string
  payee_bank?: string
  payee_account?: string
}

interface EntryRow {
  key: number
  amountText: string
  pay_amount?: number
  account_subject: string
  subjectQuery: string
  subjectOpen: boolean
  summary: string
  issue_date: string
  notes: string
  remark: string
  savedId?: string
  error?: string
  dupHint?: string
}

const props = defineProps<{
  modelValue: boolean
  schoolUid: string
  subjects: BatchSubject[]
  initial?: BatchInitial
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  saved: []
  expired: []
}>()

const common = reactive({
  payee_type: 'vendor',
  payee_name: '',
  payee_bank: '',
  payee_account: '',
})
const payees = ref<BatchPayee[]>([])
const payeeDropdownOpen = ref(false)
const rows = ref<EntryRow[]>([])
const saving = ref(false)
const bannerError = ref('')
const bannerNotice = ref('')
let nextKey = 0
let payeeTimer: ReturnType<typeof setTimeout> | undefined

const savedCount = computed(() => rows.value.filter(row => Boolean(row.savedId)).length)
const total = computed(() => (
  rows.value.reduce((sum, row) => sum + (typeof row.pay_amount === 'number' && Number.isFinite(row.pay_amount) ? Math.round(row.pay_amount * 100) : 0), 0) / 100
).toFixed(2))

function defaultSummaryOf(subjectName: string): string {
  const name = subjectName.trim()
  if (!name) return ''
  const found = props.subjects.find(item => item.name === name)
  return found?.default_summary?.trim() || `支付${name}`
}

function shouldReplaceSummary(currentText: string, prevSubj: string, nextSubj: string): boolean {
  const cur = currentText.trim()
  if (!cur) return true
  if (!prevSubj || prevSubj === nextSubj) return false
  return cur === defaultSummaryOf(prevSubj) || cur === `支付${prevSubj}`
}

function parseInvoiceDateText(raw: string): { ok: true; value: string } | { ok: false; message: string } {
  const text = raw.trim()
  if (!text) return { ok: false, message: '请填写开票日期（8 位数字，如 20260915）' }
  let year = 0, month = 0, day = 0
  if (/^\d{8}$/.test(text)) {
    year = Number(text.slice(0, 4))
    month = Number(text.slice(4, 6))
    day = Number(text.slice(6, 8))
  } else {
    const m = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?$/.exec(text)
    if (!m) return { ok: false, message: '开票日期格式不对，请填 8 位数字（如 20260915）' }
    year = Number(m[1]); month = Number(m[2]); day = Number(m[3])
  }
  const d = new Date(year, month - 1, day)
  if (month < 1 || month > 12 || day < 1 || day > 31 || d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
    return { ok: false, message: `开票日期 ${text} 不是真实存在的日期` }
  }
  if (year < 2000) return { ok: false, message: `开票日期 ${year} 年过早，请核对` }
  const pad = (n: number) => String(n).padStart(2, '0')
  const normalized = `${year}-${pad(month)}-${pad(day)}`
  const now = new Date()
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  if (normalized > today) return { ok: false, message: `开票日期 ${normalized} 晚于今天，请核对` }
  return { ok: true, value: normalized }
}

async function call(path: string, options: { method?: string; body?: unknown } = {}) {
  const response = await fetch('/api/fpgl/web/' + path, {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'X-School-Uid': props.schoolUid, ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  if (response.status === 401) { emit('expired'); throw new Error('登录已失效') }
  const value: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (!response.ok) {
    const message = isRecord(value) && typeof value.error === 'string' ? value.error : '保存失败，请稍后再试'
    throw new Error(message)
  }
  return value
}

async function fetchPayees(q = '') {
  try {
    const query = q.trim() ? '?q=' + encodeURIComponent(q.trim()) : ''
    const data = await call('payees' + query)
    payees.value = isRecord(data) && Array.isArray(data.items) ? (data.items as BatchPayee[]) : []
  } catch {
    payees.value = []
  }
}

function openPayeeDropdown() {
  if (saving.value || savedCount.value > 0) return
  payeeDropdownOpen.value = true
  void fetchPayees(common.payee_name)
}

function searchPayees() {
  payeeDropdownOpen.value = true
  clearTimeout(payeeTimer)
  payeeTimer = setTimeout(() => { void fetchPayees(common.payee_name) }, 180)
}

function closePayeeDropdown() {
  setTimeout(() => { payeeDropdownOpen.value = false }, 160)
  recheckAllRowDuplicates()
}

function selectPayee(payee: BatchPayee) {
  common.payee_name = payee.payee_name
  common.payee_bank = payee.payee_bank
  common.payee_account = payee.payee_account
  payeeDropdownOpen.value = false
  recheckAllRowDuplicates()
}

function addRow() {
  rows.value.push({
    key: ++nextKey,
    amountText: '',
    account_subject: '',
    subjectQuery: '',
    subjectOpen: false,
    summary: '',
    issue_date: '',
    notes: '',
    remark: '',
    dupHint: '',
  })
}

function updateAmount(row: EntryRow) {
  const raw = row.amountText.trim()
  row.pay_amount = raw ? Number(raw) : undefined
}

function formatAmount(row: EntryRow) {
  if (typeof row.pay_amount !== 'number' || !Number.isFinite(row.pay_amount)) return
  row.amountText = row.pay_amount.toFixed(2)
  updateAmount(row)
}

function formatDate(row: EntryRow) {
  const parsed = parseInvoiceDateText(row.issue_date)
  if (parsed.ok) row.issue_date = parsed.value
}

function filteredSubjectsFor(query: string): BatchSubject[] {
  const q = query.trim().toLowerCase()
  if (!q) return props.subjects
  return props.subjects.filter(item => item.name.toLowerCase().includes(q) || (item.default_summary ?? '').toLowerCase().includes(q))
}

function onRowSubjectInput(row: EntryRow, val: string) {
  row.subjectQuery = val
  row.subjectOpen = true
  const exact = props.subjects.find(item => item.name === val.trim())
  if (exact) {
    const prev = row.account_subject
    row.account_subject = exact.name
    if (shouldReplaceSummary(row.summary, prev, exact.name)) row.summary = defaultSummaryOf(exact.name)
  } else {
    row.account_subject = val.trim()
  }
}

function selectRowSubject(row: EntryRow, subject: BatchSubject) {
  const prev = row.account_subject
  row.account_subject = subject.name
  row.subjectQuery = subject.name
  row.subjectOpen = false
  if (shouldReplaceSummary(row.summary, prev, subject.name)) {
    row.summary = defaultSummaryOf(subject.name)
  }
}

function closeRowSubject(row: EntryRow) {
  setTimeout(() => { row.subjectOpen = false }, 160)
}

async function checkRowDuplicate(row: EntryRow) {
  row.dupHint = ''
  if (row.savedId) return
  const payeeName = common.payee_name.trim()
  const parsedDate = parseInvoiceDateText(row.issue_date)
  const payAmount = row.pay_amount
  if (!payeeName || !parsedDate.ok || typeof payAmount !== 'number' || !Number.isFinite(payAmount) || payAmount <= 0) return
  try {
    const q = JSON.stringify({ payee_name: payeeName, issue_date: parsedDate.value, pay_amount: payAmount })
    const res = await call('duplicates?q=' + encodeURIComponent(q))
    if (isRecord(res) && res.possibleDuplicate) {
      row.dupHint = '疑似与本校云端已有登记重复，请核对原件'
    }
  } catch {
    row.dupHint = ''
  }
}

function recheckAllRowDuplicates() {
  for (const row of rows.value) {
    if (!row.savedId) void checkRowDuplicate(row)
  }
}

function reset() {
  common.payee_type = props.initial?.payee_type === 'advance' ? 'advance' : 'vendor'
  common.payee_name = props.initial?.payee_name || ''
  common.payee_bank = props.initial?.payee_bank || ''
  common.payee_account = props.initial?.payee_account || ''
  bannerError.value = ''
  bannerNotice.value = ''
  payeeDropdownOpen.value = false
  rows.value = []
  addRow()
  void fetchPayees(common.payee_name)
}

watch(() => props.modelValue, visible => { if (visible) reset() })

async function close() {
  if (saving.value) return
  const hasUnsaved = rows.value.some(row => !row.savedId && (
    row.amountText.trim() || row.account_subject.trim() || row.summary.trim() || row.issue_date.trim() || row.notes.trim() || row.remark.trim()
  ))
  if (hasUnsaved) {
    const ok = await confirmAction({
      title: '关闭批量录入？',
      message: '尚有未保存的发票，关闭将放弃这些录入内容。',
      confirm: '放弃并关闭',
      danger: true,
    })
    if (!ok) return
  }
  emit('update:modelValue', false)
}

function validateRows(): boolean {
  const dateAmountKeys = new Map<string, number>()
  let hasError = false
  rows.value.forEach((row, index) => {
    const parsedDate = parseInvoiceDateText(row.issue_date)
    const amountValid = typeof row.pay_amount === 'number' && Number.isFinite(row.pay_amount)
    const key = parsedDate.ok && amountValid ? `${parsedDate.value}|${Math.round((row.pay_amount as number) * 100)}` : ''
    const sameRow = key ? dateAmountKeys.get(key) : undefined
    if (key) dateAmountKeys.set(key, index + 1)
    if (row.savedId) { row.error = ''; return }

    if (!amountValid) row.error = '请填写金额'
    else if ((row.pay_amount as number) <= 0) row.error = '金额必须大于零'
    else if (Math.abs((row.pay_amount as number) * 100 - Math.round((row.pay_amount as number) * 100)) > 1e-4) row.error = '金额最多两位小数'
    else if (!row.account_subject.trim()) row.error = '请选择记账科目'
    else if (!row.summary.trim()) row.error = '请填写摘要'
    else if (!parsedDate.ok) row.error = parsedDate.message
    else if (sameRow !== undefined) row.error = `与第 ${sameRow} 行的开票日期和金额都相同，疑似重复`
    else row.error = ''
    if (row.error) hasError = true
  })
  return !hasError
}

async function save() {
  if (saving.value) return
  bannerError.value = ''
  bannerNotice.value = ''
  const payeeName = common.payee_name.trim()
  if (!payeeName) {
    bannerError.value = '请先填写收款人：这一批发票共用同一个收款人。'
    return
  }
  if (!validateRows()) {
    bannerError.value = '请补齐或修正标红的行后再保存。'
    return
  }
  saving.value = true
  let savedThisRound = 0
  try {
    for (const row of rows.value) {
      if (row.savedId) continue
      row.error = ''
      const parsedDate = parseInvoiceDateText(row.issue_date)
      if (!parsedDate.ok) { row.error = parsedDate.message; continue }
      try {
        const res = await call('invoices', {
          method: 'POST',
          body: {
            requestId: 'web-batch-' + crypto.randomUUID(),
            values: {
              payee_type: common.payee_type,
              payee_name: payeeName,
              payee_bank: common.payee_bank.trim() || null,
              payee_account: common.payee_account.trim() || null,
              reimburser_name: common.payee_type === 'advance' ? payeeName : null,
              pay_amount: Number(row.pay_amount),
              issue_date: parsedDate.value.replaceAll('-', ''),
              account_subject: row.account_subject.trim(),
              summary: row.summary.trim(),
              notes: row.notes.trim() || null,
              remark: row.remark.trim() || null,
            },
          },
        })
        row.savedId = isRecord(res) && res.id ? String(res.id) : 'saved'
        row.dupHint = ''
        savedThisRound += 1
      } catch (cause) {
        row.error = cause instanceof Error ? cause.message : '保存失败'
      }
    }
    if (savedThisRound > 0) emit('saved')
    const remaining = rows.value.length - savedCount.value
    if (remaining > 0) {
      bannerError.value = `本次已保存 ${savedThisRound} 张，另有 ${remaining} 张未保存，请查看行内提示。`
    } else {
      bannerNotice.value = `已保存全部 ${savedCount.value} 张发票。`
    }
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="modelValue" class="be-backdrop" role="dialog" aria-modal="true" aria-labelledby="be-title" @click.self="close">
      <div class="be-dialog">
        <header class="be-head">
          <h3 id="be-title">新增发票 · 批量录入</h3>
          <button type="button" class="be-close" aria-label="关闭" :disabled="saving" @click="close">×</button>
        </header>

        <div class="be-body">
          <p class="be-info">每行一张发票，金额、记账科目、摘要和开票日期必填，其余选填。顶部公共收款信息会用于本批每张发票。</p>
          <p v-if="bannerError" class="ui-error" role="alert">{{ bannerError }}</p>
          <p v-if="bannerNotice" class="be-success" role="status">{{ bannerNotice }}</p>

          <div class="be-common">
            <div class="be-common-field be-type-field">
              <label>收款类型</label>
              <div class="seg-group" role="radiogroup" aria-label="收款类型">
                <button type="button" class="seg-btn" :class="{ active: common.payee_type === 'vendor' }" :disabled="saving || savedCount > 0" @click="common.payee_type = 'vendor'">直接支付</button>
                <button type="button" class="seg-btn" :class="{ active: common.payee_type === 'advance' }" :disabled="saving || savedCount > 0" @click="common.payee_type = 'advance'">个人垫付</button>
              </div>
            </div>
            <div class="be-common-field combo-box">
              <label for="be-payee"><span class="req">*</span> 收款人 / 收款单位</label>
              <ElInput
                id="be-payee"
                v-model="common.payee_name"
                placeholder="输入或选择收款人（支持模糊搜索）"
                autocomplete="off"
                :disabled="saving || savedCount > 0"
                @focus="openPayeeDropdown"
                @input="searchPayees"
                @blur="closePayeeDropdown"
              />
              <ul v-if="payeeDropdownOpen && payees.length" class="combo-list" role="listbox">
                <li v-for="payee in payees" :key="payee.payee_name + '|' + payee.payee_account">
                  <button type="button" @mousedown.prevent="selectPayee(payee)">
                    <strong>{{ payee.payee_name }}</strong>
                    <span class="combo-sub">{{ payee.payee_bank || '未填开户行' }} · {{ payee.payee_account }}</span>
                  </button>
                </li>
              </ul>
            </div>
            <div class="be-common-field">
              <label for="be-bank">开户行</label>
              <ElInput id="be-bank" v-model="common.payee_bank" placeholder="开户行" :disabled="saving || savedCount > 0" />
            </div>
            <div class="be-common-field">
              <label for="be-account">银行账号</label>
              <ElInput id="be-account" v-model="common.payee_account" placeholder="银行账号" :disabled="saving || savedCount > 0" />
            </div>
          </div>

          <div class="be-table-wrap">
            <table class="be-table">
              <thead>
                <tr>
                  <th style="width: 48px">序号</th>
                  <th style="width: 118px"><span class="req">*</span> 金额（元）</th>
                  <th style="width: 175px"><span class="req">*</span> 记账科目</th>
                  <th style="width: 170px"><span class="req">*</span> 摘要</th>
                  <th style="width: 130px"><span class="req">*</span> 开票日期</th>
                  <th style="width: 145px">备注</th>
                  <th style="width: 155px">发票内容</th>
                  <th style="width: 145px">状态 / 操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, index) in rows" :key="row.key" :class="{ 'row-saved': Boolean(row.savedId) }">
                  <td class="col-center">{{ index + 1 }}</td>
                  <td>
                    <span v-if="row.savedId" class="saved-amt">{{ (row.pay_amount ?? 0).toFixed(2) }}</span>
                    <input
                      v-else
                      v-model="row.amountText"
                      class="cell-input"
                      inputmode="decimal"
                      placeholder="0.00"
                      :disabled="saving"
                      aria-label="金额"
                      @input="updateAmount(row)"
                      @blur="formatAmount(row); void checkRowDuplicate(row)"
                    >
                  </td>
                  <td>
                    <span v-if="row.savedId">{{ row.account_subject }}</span>
                    <div v-else class="combo-box">
                      <input
                        class="cell-input"
                        :value="row.subjectQuery"
                        placeholder="搜索选择科目"
                        autocomplete="off"
                        :disabled="saving"
                        aria-label="记账科目"
                        @focus="row.subjectOpen = true"
                        @input="onRowSubjectInput(row, ($event.target as HTMLInputElement).value)"
                        @blur="closeRowSubject(row)"
                      >
                      <ul v-if="row.subjectOpen" class="combo-list" role="listbox">
                        <li v-if="!filteredSubjectsFor(row.subjectQuery).length" class="combo-empty">无匹配科目</li>
                        <li v-for="subject in filteredSubjectsFor(row.subjectQuery)" :key="subject.name">
                          <button type="button" :class="{ selected: row.account_subject === subject.name }" @mousedown.prevent="selectRowSubject(row, subject)">
                            <strong>{{ subject.name }}</strong>
                          </button>
                        </li>
                      </ul>
                    </div>
                  </td>
                  <td>
                    <span v-if="row.savedId">{{ row.summary }}</span>
                    <input v-else v-model="row.summary" class="cell-input" :disabled="saving" aria-label="摘要">
                  </td>
                  <td>
                    <span v-if="row.savedId">{{ row.issue_date }}</span>
                    <input
                      v-else
                      v-model="row.issue_date"
                      class="cell-input"
                      inputmode="numeric"
                      maxlength="10"
                      placeholder="如 20260915"
                      :disabled="saving"
                      aria-label="开票日期"
                      @blur="formatDate(row); void checkRowDuplicate(row)"
                    >
                  </td>
                  <td>
                    <span v-if="row.savedId">{{ row.notes || '—' }}</span>
                    <input v-else v-model="row.notes" class="cell-input" :disabled="saving" aria-label="备注">
                  </td>
                  <td>
                    <span v-if="row.savedId">{{ row.remark || '—' }}</span>
                    <input v-else v-model="row.remark" class="cell-input" :disabled="saving" aria-label="发票内容">
                  </td>
                  <td>
                    <span v-if="row.savedId" class="tag-saved">已保存</span>
                    <template v-else>
                      <div v-if="row.error" class="cell-err">{{ row.error }}</div>
                      <div v-if="row.dupHint" class="cell-dup">{{ row.dupHint }}</div>
                      <button type="button" class="link-del" :disabled="saving || rows.length === 1" @click="rows.splice(index, 1)">删除</button>
                    </template>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="be-toolbar">
            <ElButton size="small" :disabled="saving" @click="addRow">添加一张</ElButton>
            <span class="be-summary">共 {{ rows.length }} 张，金额合计 <strong>{{ total }}</strong> 元；已保存 {{ savedCount }} 张</span>
          </div>
        </div>

        <footer class="be-foot">
          <ElButton :disabled="saving" @click="close">关闭</ElButton>
          <ElButton type="primary" :disabled="saving || savedCount === rows.length" @click="save">
            {{ saving ? '保存中…' : '保存未入库发票' }}
          </ElButton>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.be-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1920;
  background: rgba(15, 23, 42, 0.48);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}
.be-dialog {
  width: min(1260px, 96vw);
  max-height: 92vh;
  background: var(--ui-surface, #fff);
  border-radius: 10px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.24);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.be-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.85rem 1.25rem;
  border-bottom: 1px solid var(--ui-border, #e5e7eb);
}
.be-head h3 { margin: 0; font-size: 1.02rem; }
.be-close {
  border: 0;
  background: transparent;
  font-size: 1.4rem;
  line-height: 1;
  cursor: pointer;
  color: var(--ui-text-muted, #64748b);
  padding: 0.1rem 0.35rem;
}
.be-body {
  padding: 0.9rem 1.25rem;
  overflow: auto;
  display: grid;
  gap: 0.75rem;
}
.be-info {
  margin: 0;
  padding: 0.55rem 0.85rem;
  border-radius: 6px;
  background: #eff6ff;
  color: #1e40af;
  font-size: 0.88rem;
}
.be-success {
  margin: 0;
  padding: 0.5rem 0.85rem;
  border-radius: 6px;
  background: #ecfdf5;
  color: #065f46;
  font-size: 0.88rem;
}
.be-common {
  display: grid;
  gap: 0.75rem;
  grid-template-columns: auto minmax(200px, 1.2fr) minmax(160px, 1fr) minmax(180px, 1fr);
  align-items: end;
}
.be-common-field { display: grid; gap: 0.3rem; }
.be-common-field label { font-size: 0.85rem; color: var(--ui-text-muted, #475569); }
.req { color: #dc2626; }
.seg-group {
  display: inline-flex;
  border: 1px solid var(--ui-border-strong, #cbd5e1);
  border-radius: 6px;
  overflow: hidden;
  height: 36px;
}
.seg-btn {
  border: 0;
  background: #fff;
  padding: 0 0.85rem;
  font: inherit;
  font-size: 0.86rem;
  cursor: pointer;
  color: var(--ui-text, #334155);
}
.seg-btn + .seg-btn { border-left: 1px solid var(--ui-border-strong, #cbd5e1); }
.seg-btn.active { background: #3b82f6; color: #fff; font-weight: 500; }
.be-table-wrap {
  border: 1px solid var(--ui-border, #e2e8f0);
  border-radius: 6px;
  overflow: visible;
  overflow-x: auto;
  min-height: 220px;
}
.be-table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
.be-table th, .be-table td {
  border-bottom: 1px solid var(--ui-border, #e2e8f0);
  padding: 0.45rem 0.45rem;
  vertical-align: top;
}
.be-table th { background: #f8fafc; text-align: left; font-weight: 600; white-space: nowrap; }
.be-table tr.row-saved td { background: #f0fdf4; }
.col-center { text-align: center; padding-top: 0.65rem; }
.saved-amt { font-variant-numeric: tabular-nums; font-weight: 500; }
.cell-input {
  width: 100%;
  box-sizing: border-box;
  padding: 0.35rem 0.5rem;
  border: 1px solid var(--ui-border-strong, #cbd5e1);
  border-radius: 4px;
  font: inherit;
  font-size: 0.86rem;
  background: #fff;
}
.cell-input:focus { outline: none; border-color: #3b82f6; }
.tag-saved {
  display: inline-block;
  padding: 0.15rem 0.5rem;
  border-radius: 4px;
  background: #dcfce7;
  color: #166534;
  font-size: 0.8rem;
  font-weight: 500;
}
.cell-err { color: #dc2626; font-size: 0.78rem; line-height: 1.4; margin-bottom: 0.2rem; }
.cell-dup { color: #b45309; font-size: 0.78rem; line-height: 1.4; margin-bottom: 0.2rem; }
.link-del {
  border: 0;
  background: transparent;
  color: #dc2626;
  cursor: pointer;
  padding: 0;
  font: inherit;
  font-size: 0.84rem;
}
.link-del:disabled { color: #94a3b8; cursor: not-allowed; }
.be-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.be-toolbar :deep(.el-button) { margin-left: 0; }
.be-summary { font-size: 0.88rem; color: var(--ui-text-muted, #475569); }
.be-foot {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  padding: 0.75rem 1.25rem;
  border-top: 1px solid var(--ui-border, #e5e7eb);
  background: var(--ui-bg-subtle, #f8fafc);
}
.be-foot :deep(.el-button) { margin-left: 0; }
.combo-box { position: relative; }
.combo-list {
  position: absolute;
  left: 0;
  right: 0;
  top: calc(100% + 2px);
  z-index: 40;
  list-style: none;
  margin: 0;
  padding: 0.2rem 0;
  background: #fff;
  border: 1px solid var(--ui-border-strong, #cbd5e1);
  border-radius: 6px;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.16);
  max-height: 13rem;
  overflow: auto;
}
.combo-list button {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  width: 100%;
  border: 0;
  background: transparent;
  padding: 0.38rem 0.65rem;
  text-align: left;
  font: inherit;
  font-size: 0.84rem;
  cursor: pointer;
  color: var(--ui-text, #1e293b);
}
.combo-list button:hover, .combo-list button.selected { background: #eff6ff; color: #1d4ed8; }
.combo-sub { font-size: 0.75rem; color: var(--ui-text-muted, #64748b); }
.combo-empty { padding: 0.45rem 0.65rem; font-size: 0.82rem; color: var(--ui-text-muted, #64748b); }
@media (max-width: 900px) {
  .be-common { grid-template-columns: 1fr; }
}
</style>
