<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { openDialog } from './dialog'

// Renders the portal's single dialog (see dialog.ts). Esc or 返回 cancels; focus goes to the reason box or the main button.
const reason = ref('')
const box = ref<HTMLElement>()
watch(openDialog, value => {
  reason.value = ''
  if (value) void nextTick(() => box.value?.querySelector<HTMLElement>('textarea, input, .dialog-confirm')?.focus())
})
function cancel() { openDialog.value?.resolve(null) }
function confirm() {
  const request = openDialog.value
  if (!request) return
  if (request.reason?.required && !reason.value.trim()) return
  request.resolve({ reason: reason.value.trim() })
}
const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && openDialog.value) cancel() }
onMounted(() => document.addEventListener('keydown', onKey))
onBeforeUnmount(() => document.removeEventListener('keydown', onKey))
</script>

<template>
  <div v-if="openDialog" class="dialog-backdrop" @click.self="cancel">
    <section ref="box" class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dialog-title" :aria-describedby="openDialog.message ? 'dialog-message' : undefined">
      <h2 id="dialog-title">{{ openDialog.title }}</h2>
      <p v-if="openDialog.message" id="dialog-message">{{ openDialog.message }}</p>
      <form v-if="openDialog.reason" id="dialog-form" class="ui-field" @submit.prevent="confirm">
        <label for="dialog-reason">{{ openDialog.reason.label }}<small v-if="openDialog.reason.required" class="required">必填</small></label>
        <ElInput id="dialog-reason" v-model="reason" type="textarea" :rows="3" maxlength="200" :placeholder="openDialog.reason.placeholder" />
      </form>
      <div class="dialog-actions">
        <ElButton class="dialog-confirm" :type="openDialog.danger ? 'danger' : 'primary'" :disabled="Boolean(openDialog.reason?.required && !reason.trim())" @click="confirm">{{ openDialog.confirm }}</ElButton>
        <ElButton @click="cancel">返回</ElButton>
      </div>
    </section>
  </div>
</template>

<style scoped>
.dialog-backdrop { position: fixed; inset: 0; z-index: 3000; background: rgba(15, 23, 42, .35); display: grid; place-items: center; padding: 16px; }
.dialog { width: min(100%, 440px); background: var(--ui-surface, #fff); border-radius: 8px; padding: 20px 22px; display: grid; gap: 12px; box-shadow: 0 12px 32px rgba(15, 23, 42, .2); }
.dialog h2 { margin: 0; font-size: 16px; }
.dialog p { margin: 0; color: var(--ui-text-2, #374151); line-height: 1.6; }
.dialog-actions { display: flex; gap: 8px; justify-content: flex-end; }
.dialog-actions .el-button { margin-left: 0; }
.required { margin-left: 0.35rem; color: var(--ui-danger, #b91c1c); font-weight: normal; }
</style>
