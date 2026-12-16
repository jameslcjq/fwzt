<script setup lang="ts">
import { onMounted, ref } from 'vue'
import TravelForm, { type TravelPayload } from './TravelForm.vue'
import type { TravelPolicy } from '../shared/travel-policy'

// Public registration page opened from a school's QR code: /travel/register?s=<slug>. No sign-in; the server forces the
// school from the slug, limits how often a client may submit, and stops registrations when the licence has expired.
const slug = new URLSearchParams(window.location.search).get('s') ?? ''
const schoolName = ref('')
const policies = ref<TravelPolicy[]>([])
const state = ref<'loading' | 'ready' | 'missing' | 'done'>('loading')
const busy = ref(false)
const error = ref('')
const number = ref('')
const messages: Record<string, string> = {
  school_unavailable: '该学校未开通或授权已过期，暂不能提交差旅登记。', too_many_requests: '提交过于频繁，请稍后再试。', invalid_body: '请完整填写必填项。', body_too_large: '内容过长。',
}

onMounted(async () => {
  try {
    const response = await fetch('/api/public/travel/school?s=' + encodeURIComponent(slug), { cache: 'no-store', credentials: 'omit' })
    const data: unknown = response.ok ? await response.json() : undefined
    if (data && typeof data === 'object' && 'school_name' in data && typeof data.school_name === 'string') {
      schoolName.value = data.school_name
      policies.value = 'policies' in data && Array.isArray(data.policies) ? data.policies : []
      state.value = 'ready'
    } else state.value = 'missing'
  } catch { state.value = 'missing' }
})

async function submit(payload: TravelPayload) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const response = await fetch('/api/public/travel/applications', { method: 'POST', credentials: 'omit', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, school_slug: slug }) })
    const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
    if (!response.ok) {
      const record = (data ?? {}) as { error?: string; message?: string }
      error.value = record.message ?? messages[record.error ?? ''] ?? '提交未完成，请稍后重试。'
    } else {
      number.value = String((data as { applicationNo?: string }).applicationNo ?? '')
      state.value = 'done'
    }
  } catch { error.value = '暂时无法连接，请稍后重试。' } finally { busy.value = false }
}
</script>

<template>
  <main class="ui-auth-screen public-travel">
    <section class="ui-auth-card" aria-labelledby="public-travel-title">
      <h1 id="public-travel-title">{{ schoolName || '差旅登记' }}</h1>
      <p v-if="state === 'loading'" role="status">正在打开…</p>
      <p v-else-if="state === 'missing'" class="ui-error" role="alert">这个二维码无效或已被重置，请向学校管理员获取新的二维码。</p>
      <p v-else-if="state === 'done'" class="ui-success" role="status">登记已提交，登记编号 {{ number }}。可以关闭本页。</p>
      <template v-else>
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <TravelForm :busy="busy" :policies="policies" submit-label="提交登记" @submit="submit" @cancel="state = 'ready'" />
      </template>
    </section>
  </main>
</template>

<style scoped>
.public-travel .ui-auth-card { max-width: 50rem; width: 100%; }
.public-travel h1 { margin-bottom: 1rem; }
</style>
