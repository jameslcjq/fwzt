import { ApiError, isRecord } from './api'

// Calls the school-scoped API: /api/schools/:schoolUid/... The server decides access from the session, the school and
// the role; this layer only carries the request and turns an error response into one readable failure.
export class SchoolApiError extends ApiError {
  constructor(status: number, code: string, readonly detail?: string) {
    super(status, code)
  }
}

const errorNames: Record<string, string> = {
  invalid_session: '登录已失效，请重新登录。', conflict: '资料已被他人修改，请刷新后重新核对。', person_not_found: '人员不在本校。', record_not_found: '资料不存在。', password_change_required: '请先修改密码。', role_not_allowed: '当前岗位无权办理该业务。',
  module_inactive: '该学校的这项业务授权已到期或未开通。', school_not_found: '学校不存在或已停用。', origin_not_allowed: '请求来源无效，请刷新页面。',
  unsupported_media_type: '请求格式不正确。', body_too_large: '文件过大。', invalid_body: '请求内容不正确。', hr_unavailable: '服务暂时不可用，请稍后再试。',
}

export function describeSchoolError(error: unknown): string {
  if (error instanceof SchoolApiError) return error.detail ?? errorNames[error.code] ?? '暂时无法办理，请稍后再试。'
  return '暂时无法办理，请稍后再试。'
}

export async function schoolRequest(schoolUid: string, path: string, options: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown; requestId?: string } = {}): Promise<unknown> {
  const response = await fetch('/api/schools/' + encodeURIComponent(schoolUid) + '/' + path, {
    method: options.method ?? 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: options.body === undefined ? undefined : { 'Content-Type': 'application/json', ...(options.requestId ? { 'X-Request-Id': options.requestId } : {}) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const value: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (!response.ok) {
    const code = isRecord(value) && typeof value.error === 'string' ? value.error : 'request_failed'
    throw new SchoolApiError(response.status, code, isRecord(value) && typeof value.message === 'string' ? value.message : undefined)
  }
  return value
}

export function downloadJson(filename: string, value: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}
