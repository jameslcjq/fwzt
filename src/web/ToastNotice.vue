<script setup lang="ts">
import { watch } from 'vue'
import { toast } from './toast'

// Bridges a page's `notice` text to the toast: whenever the page sets a success message it is shown as a toast and the
// page's own text is cleared, so pages keep writing `notice.value = '…'` as before.
const notice = defineModel<string>({ required: true })
watch(notice, text => {
  if (!text) return
  toast(text)
  notice.value = ''
}, { immediate: true })
</script>

<template><span hidden /></template>
