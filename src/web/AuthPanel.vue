<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { ref } from 'vue'

const props = defineProps<{
  mode: 'login' | 'required' | 'change'
  busy: boolean
  error: string
  notice: string
}>()
const emit = defineEmits<{
  login: [username: string, password: string]
  change: [current: string, replacement: string]
  cancel: []
  logout: []
}>()

const username = ref('')
const current = ref('')
const replacement = ref('')
const confirmation = ref('')
const formError = ref('')

function submit() {
  if (props.busy) return
  formError.value = ''
  if (props.mode === 'login') {
    if (!username.value.trim() || !current.value) {
      formError.value = '请输入账号和密码。'
      return
    }
    emit('login', username.value, current.value)
    current.value = ''
    return
  }
  if (!current.value || !replacement.value || !confirmation.value) {
    formError.value = '请完整填写密码。'
    return
  }
  if ([...replacement.value].length < 15 || new TextEncoder().encode(replacement.value).length > 72) {
    formError.value = '新密码至少 15 个字符，最多 72 个 UTF-8 字节。'
    return
  }
  if (replacement.value !== confirmation.value) {
    formError.value = '两次输入的新密码不一致。'
    return
  }
  emit('change', current.value, replacement.value)
  current.value = ''
  replacement.value = ''
  confirmation.value = ''
}
</script>

<template>
  <section class="ui-auth-card" aria-labelledby="auth-title">
    <h1 id="auth-title">{{ mode === 'login' ? '教育局统一门户' : '修改密码' }}</h1>
    <p v-if="mode === 'login'" class="ui-auth-description">使用学校分配的账号登录</p>
    <p v-else-if="mode === 'required'" class="ui-auth-description">首次登录需修改密码，改密后请重新登录。</p>
    <p v-if="notice" class="ui-success" role="status">{{ notice }}</p>
    <form class="ui-auth-form" :aria-busy="busy" @submit.prevent="submit">
      <div v-if="mode === 'login'" class="ui-field">
        <label for="portal-username">账号</label>
        <ElInput id="portal-username" v-model="username" autocomplete="username" required :disabled="busy" />
      </div>
      <div class="ui-field">
        <label for="portal-current">{{ mode === 'login' ? '密码' : '当前密码' }}</label>
        <ElInput id="portal-current" v-model="current" type="password" autocomplete="current-password" required :disabled="busy" />
      </div>
      <template v-if="mode !== 'login'">
        <div class="ui-field">
          <label for="portal-new">新密码</label>
          <ElInput id="portal-new" v-model="replacement" type="password" autocomplete="new-password"
            aria-describedby="password-rules" required :disabled="busy" />
          <small id="password-rules">至少 15 个字符，最多 72 个 UTF-8 字节。</small>
        </div>
        <div class="ui-field">
          <label for="portal-confirm">确认新密码</label>
          <ElInput id="portal-confirm" v-model="confirmation" type="password" autocomplete="new-password" required :disabled="busy" />
        </div>
      </template>
      <p v-if="formError || error" class="ui-error" role="alert">{{ formError || error }}</p>
      <ElButton class="ui-auth-submit" type="primary" native-type="submit" :loading="busy">
        {{ mode === 'login' ? '登录' : '修改密码' }}
      </ElButton>
      <ElButton v-if="mode === 'change'" class="ui-auth-return" link :disabled="busy" @click="emit('cancel')">返回工作台</ElButton>
      <ElButton v-else-if="mode === 'required'" class="ui-auth-return" link :disabled="busy" @click="emit('logout')">退出登录</ElButton>
    </form>
  </section>
</template>
