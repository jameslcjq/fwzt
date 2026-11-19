<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { ApiError } from './api'
import AuthPanel from './AuthPanel.vue'
import Workspace from './Workspace.vue'
import { usePortalStore } from './portal-store'
import { navigate } from './router'

const portal = usePortalStore()
const busy = ref(false)
const errorMessage = ref('')
const editingPassword = ref(false)
const content = ref<HTMLElement>()
const view = computed(() => portal.state === 'workspace' && editingPassword.value ? 'change' : portal.state)

onMounted(() => { void portal.restore() })
watch(view, async current => {
  errorMessage.value = ''
  if (current === 'loading') return
  await nextTick()
  content.value?.focus()
})

const errorMessages: Record<string, string> = {
  invalid_body: '请完整填写必填项。',
  invalid_new_password: '新密码至少 15 个字符，最多 72 个 UTF-8 字节。',
  password_reused: '新密码必须与当前密码不同。',
  origin_not_allowed: '请从当前门户页面重新操作。',
  body_too_large: '输入内容过长，请缩短后重试。',
}

function handleExpired() {
  editingPassword.value = false
  navigate({ name: 'home' }, { replace: true })
  portal.showLogin('登录已失效，请重新登录。')
}

async function submit(action: 'login' | 'change' | 'logout', run: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  errorMessage.value = ''
  try {
    await run()
    editingPassword.value = false
    if (action === 'logout' || action === 'change') navigate({ name: 'home' }, { replace: true })
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.code === 'invalid_session') {
        handleExpired()
      } else if (error.code === 'invalid_credentials') {
        errorMessage.value = action === 'change' ? '当前密码不正确。' : '账号或密码不正确。'
      } else {
        errorMessage.value = errorMessages[error.code] ?? '操作未完成，请稍后重试。'
      }
    } else {
      errorMessage.value = '暂时无法连接门户，请稍后重试。'
    }
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <main v-if="view !== 'workspace'" ref="content" class="ui-auth-screen" tabindex="-1">
    <AuthPanel
      v-if="view === 'login' || view === 'required' || view === 'change'"
      :key="view"
      :mode="view"
      :busy="busy"
      :error="errorMessage"
      :notice="portal.notice"
      @login="(username, password) => submit('login', () => portal.login(username, password))"
      @change="(current, replacement) => submit('change', () => portal.changePassword(current, replacement))"
      @cancel="editingPassword = false"
      @logout="submit('logout', portal.logout)"
    />
    <section v-else class="ui-auth-card" aria-labelledby="portal-heading">
      <h1 id="portal-heading">老九办公云平台</h1>
      <p v-if="view === 'loading'" role="status">正在检查登录状态…</p>
      <template v-else>
        <p role="alert">暂时无法打开门户。请检查连接后重试。</p>
        <ElButton type="primary" @click="portal.restore">重新连接</ElButton>
      </template>
    </section>
  </main>
  <div v-else-if="portal.workspace" ref="content" tabindex="-1">
    <Workspace
      :data="portal.workspace"
      :busy="busy"
      :error="errorMessage"
      @change="editingPassword = true"
      @logout="submit('logout', portal.logout)"
      @expired="handleExpired"
    />
  </div>
</template>
