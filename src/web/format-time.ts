// Timestamps arrive from the server as ISO text (UTC); people read them in their own local time.
const pad = (value: number) => String(value).padStart(2, '0')

export function formatTime(value: string | null | undefined): string {
  if (!value) return '—'
  const time = new Date(String(value).replace(' ', 'T'))
  if (Number.isNaN(time.getTime())) return value
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${pad(time.getHours())}:${pad(time.getMinutes())}`
}
