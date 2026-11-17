import { shallowRef } from 'vue'

// One dialog for the whole portal (UX round 2, 2026-11-18), replacing the browser's own confirm() and prompt(): the title
// says what will happen, the message says what it affects, the button names the action, and a reason box sits inside the
// dialog when one is needed. Rendered by DialogHost.vue.
export interface DialogRequest {
  title: string
  message?: string
  confirm: string
  danger?: boolean
  reason?: { label: string; required: boolean; placeholder?: string }
  resolve: (answer: { reason: string } | null) => void
}

export const openDialog = shallowRef<DialogRequest | null>(null)

function ask(request: Omit<DialogRequest, 'resolve'>): Promise<{ reason: string } | null> {
  openDialog.value?.resolve(null)
  return new Promise(resolve => {
    openDialog.value = { ...request, resolve: answer => { openDialog.value = null; resolve(answer) } }
  })
}

// Resolves true when the person confirms, false when they go back.
export async function confirmAction(options: { title: string; message?: string; confirm: string; danger?: boolean }): Promise<boolean> {
  return (await ask(options)) !== null
}

// Resolves to the reason typed (trimmed), or null when the person goes back.
export async function askReason(options: { title: string; message?: string; confirm: string; label: string; required?: boolean; placeholder?: string; danger?: boolean }): Promise<string | null> {
  const answer = await ask({ title: options.title, message: options.message, confirm: options.confirm, danger: options.danger,
    reason: { label: options.label, required: options.required ?? true, placeholder: options.placeholder } })
  return answer === null ? null : answer.reason
}
