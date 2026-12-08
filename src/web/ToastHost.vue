<script setup lang="ts">
import { toasts } from './toast'
</script>

<template>
  <div class="toast-host" role="status" aria-live="polite">
    <TransitionGroup name="toast">
      <p v-for="item in toasts" :key="item.id" class="toast">{{ item.text }}</p>
    </TransitionGroup>
  </div>
</template>

<style scoped>
.toast-host { position: fixed; top: 64px; left: 50%; transform: translateX(-50%); z-index: 3100; display: grid; gap: 8px; width: min(92vw, 480px); pointer-events: none; }
.toast { margin: 0; padding: 10px 14px; border-radius: 6px; background: var(--ui-success-bg, #ecfdf5); color: var(--ui-success-text, #065f46); border: 1px solid rgba(6, 95, 70, .18); box-shadow: 0 6px 18px rgba(15, 23, 42, .12); text-align: center; }
.toast-enter-active, .toast-leave-active { transition: opacity .2s ease, transform .2s ease; }
.toast-enter-from, .toast-leave-to { opacity: 0; transform: translateY(-6px); }
@media (prefers-reduced-motion: reduce) { .toast-enter-active, .toast-leave-active { transition: none; } }
</style>
