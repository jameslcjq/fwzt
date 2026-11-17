<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { ref } from 'vue'
import ToastNotice from './ToastNotice.vue'
import { confirmAction } from './dialog'
import { isRecord } from './api'
import { describeSchoolError, schoolRequest } from './school-api'

const props = defineProps<{ schoolUid: string; roles: string[] }>()
const emit = defineEmits<{ expired: [] }>()
const canWrite = props.roles.includes('school_hr') || props.roles.includes('school_admin')
const form = ref({ form: 'basicInfo', fileName: '', rows: '' })
const preview = ref<Record<string, unknown> | null>(null)
const busy = ref(false)
const error = ref('')
const notice = ref('')

async function run(action: () => Promise<void>) { if (busy.value) return; busy.value = true; error.value = ''; notice.value = ''; try { await action() } catch (failure) { if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) emit('expired'); else error.value = describeSchoolError(failure) } finally { busy.value = false } }

function previewRows() {
  void run(async () => {
    const rows = form.value.rows.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
      const [name, kind] = line.split(/[,，]/).map(part => part.trim())
      return { name, kind: kind || 'basic', values: { 姓名: name } }
    })
    if (!rows.length) throw new Error('请至少输入一行登记数据')
    const data = await schoolRequest(props.schoolUid, 'registration-batches/preview', { method: 'POST', body: { form: form.value.form, fileName: form.value.fileName || '登记表.xlsx', rows } })
    if (!isRecord(data)) throw new Error('Unexpected preview response')
    preview.value = data as Record<string, unknown>
    notice.value = '预览已生成，导入前请先核对每一行。'
  })
}

async function applyPreview() {
  if (!preview.value || typeof preview.value.batchUid !== 'string') { error.value = '请先生成导入预览'; return }
  if (!await confirmAction({ title: '应用这个导入批次？', message: '应用后，预览里列出的资料会按批次写入，批次标记为已应用。', confirm: '应用批次' })) return
  void run(async () => {
    if (!preview.value || typeof preview.value.batchUid !== 'string') throw new Error('请先生成导入预览')
    await schoolRequest(props.schoolUid, 'registration-batches/' + encodeURIComponent(preview.value.batchUid) + '/apply', { method: 'POST', body: {} })
    notice.value = '批次已应用。'
  })
}
</script>

<template>
  <section class="import-page" aria-labelledby="import-title">
    <h2 id="import-title" class="page-subtitle">登记导入</h2>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />
    <div class="ui-field"><label for="import-form">表格</label><select id="import-form" v-model="form.form" :disabled="busy"><option value="basicInfo">在编教职工基本信息登记表</option><option value="assessment">年度考核结果登记表</option></select></div>
    <div class="ui-field"><label for="import-file">文件名</label><ElInput id="import-file" v-model="form.fileName" :disabled="busy" /></div>
    <div class="ui-field"><label for="import-rows">登记行（每行：姓名，档案类别，可不填类别默认基本资料）</label><ElInput id="import-rows" v-model="form.rows" type="textarea" :rows="6" :disabled="busy" /></div>
    <ElButton type="primary" :disabled="!canWrite || busy || !form.rows.trim()" @click="previewRows">生成导入预览</ElButton>
    <ElButton v-if="preview" :disabled="!canWrite || busy" @click="applyPreview">应用导入</ElButton>
    <p v-if="preview" class="hint">总行数 {{ preview.total }}，已匹配 {{ preview.matched }}，批次 {{ preview.batchUid }}。预览不会写入；应用导入只更新批次状态。</p>
  </section>
</template>

<style scoped>.page-subtitle { margin: 0 0 0.75rem; font-size: 1rem; } .import-page { display: grid; gap: 0.75rem; max-width: 48rem; } .import-page select { min-height: 40px; padding: 0.4rem 0.6rem; font: inherit; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); } .hint { color: var(--ui-text-muted, #5b6573); } .import-page .el-button { margin-left: 0; justify-self: start; }</style>
