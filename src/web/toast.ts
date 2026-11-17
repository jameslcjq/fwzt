import { ref } from 'vue'

// Success messages (UX round 2, 2026-11-18): shown briefly at the top and then gone, instead of staying on the page until
// the next action. Longer messages stay a little longer so they can be read. Errors are not toasts: they stay where the
// problem is until it is fixed.
export interface Toast { id: number; text: string }
export const toasts = ref<Toast[]>([])
let next = 1

export function toast(text: string) {
  const id = next++
  toasts.value = [...toasts.value.slice(-2), { id, text }]
  const duration = Math.min(8000, 3000 + text.length * 80)
  setTimeout(() => { toasts.value = toasts.value.filter(item => item.id !== id) }, duration)
}
