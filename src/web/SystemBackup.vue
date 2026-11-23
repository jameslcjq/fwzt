<script setup lang="ts">
import { ElButton } from 'element-plus'
import { onMounted, ref } from 'vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'

const emit = defineEmits<{ close: []; expired: [] }>()

interface BackupStatus {
  running: boolean
  interval_hours: number
  retention_count: number
  file_count: number
  last_backup_at: string | null
  next_backup_due_at: string | null
  files: { name: string; size: number; created_at: string }[]
  attachment_mirrors?: { name: string; file_count: number; total_bytes: number; last_synced_at: string | null }[]
}

const backup = ref<BackupStatus | null>(null)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const heading = ref<HTMLElement>()

const time = (value: string | null) => value ? value.replace('T', ' ').slice(0, 19) : '—'
const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`

async function request(path: string, method = 'GET') {
  const response = await fetch('/api/platform/bureau/' + path, { method, credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
  const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (response.status === 401) { emit('expired'); throw new Error('expired') }
  if (!response.ok) throw new Error(isRecord(data) && typeof data.message === 'string' ? data.message : '暂时无法获取备份状态，请稍后再试。')
  return data
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try { await action() } catch (failure) {
    if (!(failure instanceof Error && failure.message === 'expired')) error.value = failure instanceof Error ? failure.message : '暂时无法办理。'
  } finally { busy.value = false }
}

async function load() {
  const data = await request('backups/status')
  if (isRecord(data) && Array.isArray(data.files)) backup.value = data as unknown as BackupStatus
}

function runBackup() {
  void run(async () => {
    const result = await request('backups/run', 'POST')
    if (isRecord(result) && isRecord(result.status) && Array.isArray(result.status.files)) {
      backup.value = result.status as unknown as BackupStatus
      notice.value = '备份已完成。'
    }
  })
}

onMounted(() => { heading.value?.focus(); void run(load) })
</script>

<template>
  <section class="ui-panel" aria-labelledby="sys-backup-title">
    <header class="ui-panel-head ui-archive-head">
      <h1 id="sys-backup-title" ref="heading" tabindex="-1">系统数据备份</h1>
      <ElButton @click="emit('close')">返回首页</ElButton>
    </header>
    <div class="backup-body">
      <p v-if="busy" role="status">正在处理…</p>
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <ToastNotice v-model="notice" />
      <template v-if="backup">
        <dl class="backup-meta">
          <div><dt>最近备份</dt><dd>{{ time(backup.last_backup_at) }}</dd></div>
          <div><dt>下次到期</dt><dd>{{ time(backup.next_backup_due_at) }}</dd></div>
          <div><dt>已保留</dt><dd>{{ backup.file_count }} 份（最多 {{ backup.retention_count }} 份，每 {{ backup.interval_hours }} 小时一次）</dd></div>
          <div v-if="backup.attachment_mirrors?.length">
            <dt>附件镜像</dt>
            <dd>{{ backup.attachment_mirrors.map(m => `${m.name} ${m.file_count} 个（${size(m.total_bytes)}）`).join('；') }}</dd>
          </div>
        </dl>
        <div>
          <ElButton type="primary" :disabled="busy || backup.running" @click="runBackup">立即备份</ElButton>
          <ElButton :disabled="busy" @click="run(load)">刷新状态</ElButton>
        </div>
        <ul v-if="backup.files.length" class="backup-files">
          <li v-for="file in backup.files" :key="file.name">{{ file.name }} · {{ size(file.size) }} · {{ time(file.created_at) }}</li>
        </ul>
        <p v-else class="hint">尚无备份文件。</p>
      </template>
    </div>
  </section>
</template>

<style scoped>
.backup-body { padding: 1rem; display: grid; gap: 0.75rem; }
.backup-meta { margin: 0; display: grid; gap: 0.4rem; }
.backup-meta > div { display: flex; gap: 0.75rem; flex-wrap: wrap; }
.backup-meta dt { min-width: 5rem; color: var(--ui-text-3, #6b7280); }
.backup-meta dd { margin: 0; }
.backup-files { margin: 0; padding-left: 1.25rem; display: grid; gap: 0.25rem; font-family: monospace; font-size: 0.85rem; }
.hint { margin: 0; color: var(--ui-text-3, #6b7280); }
</style>
