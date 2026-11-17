<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'

// A panel that slides in from the right for a form, so the list stays visible behind it and the person never has to
// scroll to find the form. Esc or the backdrop closes it; focus moves into it on open. Full width on a phone.
const props = defineProps<{ title: string; wide?: boolean }>()
const emit = defineEmits<{ close: [] }>()
const panel = ref<HTMLElement>()
const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') emit('close') }
onMounted(() => {
  document.addEventListener('keydown', onKey)
  void nextTick(() => (panel.value?.querySelector<HTMLElement>('input, select, textarea, button') ?? panel.value)?.focus())
})
onBeforeUnmount(() => document.removeEventListener('keydown', onKey))
</script>

<template>
  <div class="side-backdrop" @click.self="emit('close')">
    <section ref="panel" class="side-panel" :class="{ wide: props.wide }" role="dialog" aria-modal="true" :aria-label="title" tabindex="-1">
      <header class="side-head">
        <h2>{{ title }}</h2>
        <button type="button" class="side-close" aria-label="关闭" @click="emit('close')">×</button>
      </header>
      <div class="side-body"><slot /></div>
      <footer v-if="$slots.footer" class="side-foot"><slot name="footer" /></footer>
    </section>
  </div>
</template>

<style scoped>
.side-backdrop { position: fixed; inset: 0; z-index: 50; background: rgba(15, 23, 42, .28); display: flex; justify-content: flex-end; }
.side-panel { width: min(100%, 560px); height: 100%; background: var(--ui-surface, #fff); box-shadow: -8px 0 24px rgba(15, 23, 42, .12); display: grid; grid-template-rows: auto 1fr auto; outline: none; }
.side-panel.wide { width: min(100%, 760px); }
.side-head { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: 14px 20px; border-bottom: 1px solid var(--ui-border, #e5e7eb); }
.side-head h2 { margin: 0; font-size: 16px; }
.side-close { border: 0; background: none; font-size: 22px; line-height: 1; cursor: pointer; color: var(--ui-text-3, #6b7280); min-width: 36px; min-height: 36px; }
.side-body { overflow-y: auto; padding: 16px 20px; }
.side-foot { padding: 12px 20px; border-top: 1px solid var(--ui-border, #e5e7eb); display: flex; gap: 0.5rem; flex-wrap: wrap; background: var(--ui-surface, #fff); }
.side-foot :deep(.el-button) { margin-left: 0; }
</style>
