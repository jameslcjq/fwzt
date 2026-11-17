<script setup lang="ts">
import { ElButton } from 'element-plus'
import { onMounted, ref } from 'vue'
import { isRecord } from './api'
import { describeSchoolError, schoolRequest, SchoolApiError } from './school-api'

// Attachments of one record (an HR record or a travel registration). PDF, PNG or JPEG up to 5 MB; the server checks the
// type from the file's own bytes. Removing only unlinks the file from this record.
const props = defineProps<{ schoolUid: string; basePath: string; title: string; canWrite: boolean }>()
const emit = defineEmits<{ close: []; expired: [] }>()
interface FileMeta { fileUid: string; fileName: string; mimeType: string; fileSize: number }
const files = ref<FileMeta[]>([])
const busy = ref(false)
const error = ref('')
const input = ref<HTMLInputElement>()

function fail(failure: unknown) {
  if (failure instanceof SchoolApiError && failure.status === 401) { emit('expired'); return }
  error.value = describeSchoolError(failure)
}
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await action() } catch (failure) { fail(failure) } finally { busy.value = false }
}
function accept(value: unknown) {
  if (!Array.isArray(value) || !value.every(isRecord)) throw new Error('Unexpected attachment response')
  files.value = value as unknown as FileMeta[]
}
const load = () => run(async () => accept(await schoolRequest(props.schoolUid, props.basePath)))

function upload() {
  const file = input.value?.files?.[0]
  if (!file) return
  void run(async () => {
    const response = await fetch('/api/schools/' + encodeURIComponent(props.schoolUid) + '/' + props.basePath, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) }, body: file,
    })
    const value: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
    if (!response.ok) {
      throw new SchoolApiError(response.status, isRecord(value) && typeof value.error === 'string' ? value.error : 'request_failed',
        isRecord(value) && typeof value.message === 'string' ? value.message : response.status === 413 ? '文件不能超过 5MB' : undefined)
    }
    accept(value)
    if (input.value) input.value.value = ''
  })
}
function remove(file: FileMeta) {
  void run(async () => accept(await schoolRequest(props.schoolUid, props.basePath + '/' + encodeURIComponent(file.fileUid), { method: 'DELETE' })))
}
const href = (file: FileMeta) => '/api/schools/' + encodeURIComponent(props.schoolUid) + '/' + props.basePath + '/' + encodeURIComponent(file.fileUid)
const size = (bytes: number) => bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB'

onMounted(load)
</script>

<template>
  <section class="ui-panel attachment-panel" :aria-label="title">
    <div class="ui-panel-head"><h3>{{ title }}</h3><ElButton size="small" @click="emit('close')">收起</ElButton></div>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <ul v-if="files.length" class="files">
      <li v-for="file in files" :key="file.fileUid">
        <a :href="href(file)" download>{{ file.fileName }}</a> <span class="hint">{{ size(file.fileSize) }}</span>
        <ElButton v-if="canWrite" size="small" text :disabled="busy" @click="remove(file)">移除</ElButton>
      </li>
    </ul>
    <p v-else class="hint">还没有附件。</p>
    <div v-if="canWrite" class="upload">
      <label :for="'attachment-input-' + basePath">添加附件（PDF、PNG、JPEG，5MB 以内）</label>
      <input :id="'attachment-input-' + basePath" ref="input" type="file" accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg" :disabled="busy" />
      <ElButton size="small" type="primary" :disabled="busy" @click="upload">上传</ElButton>
    </div>
  </section>
</template>

<style scoped>
.attachment-panel { padding: 0.75rem 1rem; display: grid; gap: 0.5rem; }
.attachment-panel h3 { margin: 0; font-size: 0.95rem; }
.files { margin: 0; padding-left: 1.25rem; display: grid; gap: 0.25rem; }
.upload { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.hint { color: var(--ui-text-muted, #5b6573); font-size: 0.875rem; margin: 0; }
</style>
