import { computed, ref } from 'vue'

// Every page of the portal has its own address, so refresh, the browser's back button, bookmarks and links sent to a
// colleague all work. A tiny history-API router; no extra dependency.
//   /                                   home
//   /w/school/<schoolUid>/<page>[/<sub>] a school page; <sub> is e.g. the person on the HR records page
//   /w/tools/<tool>                     a region or platform tool (报表归档、学校与账号…)
export type Route =
  | { name: 'home' }
  | { name: 'school'; schoolUid: string; page: string; sub: string | null }
  | { name: 'tool'; tool: string }

function parse(pathname: string): Route {
  const parts = pathname.split('/').filter(Boolean).map(part => { try { return decodeURIComponent(part) } catch { return part } })
  if (parts[0] === 'w' && parts[1] === 'school' && parts[2] && parts[3]) return { name: 'school', schoolUid: parts[2], page: parts[3], sub: parts[4] ?? null }
  if (parts[0] === 'w' && parts[1] === 'tools' && parts[2]) return { name: 'tool', tool: parts[2] }
  return { name: 'home' }
}

export function pathOf(route: Route): string {
  if (route.name === 'school') return ['', 'w', 'school', route.schoolUid, route.page, ...(route.sub ? [route.sub] : [])].map(encodeURIComponent).join('/')
  if (route.name === 'tool') return '/w/tools/' + encodeURIComponent(route.tool)
  return '/'
}

const current = ref<Route>(parse(window.location.pathname))
window.addEventListener('popstate', () => { current.value = parse(window.location.pathname) })

export const route = computed(() => current.value)

export function navigate(next: Route, options: { replace?: boolean } = {}) {
  const path = pathOf(next)
  if (path !== window.location.pathname) {
    if (options.replace) window.history.replaceState(null, '', path)
    else window.history.pushState(null, '', path)
  }
  current.value = parse(path)
  window.scrollTo({ top: 0 })
}
