import { defineStore } from 'pinia'
import { ref } from 'vue'
import { ApiError, portalApi, type PortalSession, type PortalWorkspace } from './api'

type PortalState = 'loading' | 'login' | 'required' | 'workspace' | 'unavailable'

export const usePortalStore = defineStore('portal', () => {
  const state = ref<PortalState>('loading')
  const workspace = ref<PortalWorkspace | null>(null)
  const notice = ref('')

  function showLogin(message = '') {
    workspace.value = null
    notice.value = message
    state.value = 'login'
  }

  async function enter(session: PortalSession) {
    workspace.value = null
    notice.value = ''
    if (session.mustChangePassword) {
      state.value = 'required'
      return
    }
    try {
      workspace.value = await portalApi.workspace()
      state.value = 'workspace'
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        showLogin('登录已失效，请重新登录。')
        return
      }
      if (error instanceof ApiError && error.code === 'password_change_required') {
        state.value = 'required'
        return
      }
      state.value = 'unavailable'
    }
  }

  async function restore() {
    workspace.value = null
    state.value = 'loading'
    try {
      await enter(await portalApi.session())
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) showLogin()
      else state.value = 'unavailable'
    }
  }

  async function login(username: string, password: string) {
    await enter(await portalApi.login(username, password))
  }

  async function changePassword(currentPassword: string, newPassword: string) {
    await portalApi.changePassword(currentPassword, newPassword)
    showLogin('密码已修改，请使用新密码重新登录。')
  }

  async function logout() {
    await portalApi.logout()
    showLogin()
  }

  return { state, workspace, notice, restore, login, changePassword, logout, showLogin }
})
