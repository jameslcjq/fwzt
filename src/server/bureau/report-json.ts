export class InvalidReportJsonError extends Error {}

export function canonicalReportJson(value: unknown, maxDepth = Infinity): string {
  const ancestors = new Set<object>()
  function encode(item: unknown): string {
    if (item === null || typeof item === 'string' || typeof item === 'boolean' ||
        (typeof item === 'number' && Number.isFinite(item))) return JSON.stringify(item)
    if (typeof item !== 'object' || ancestors.has(item) || ancestors.size >= maxDepth) {
      throw new InvalidReportJsonError('Invalid JSON in report')
    }
    ancestors.add(item)
    try {
      if (Array.isArray(item)) return '[' + Array.from(item, encode).join(',') + ']'
      const prototype = Object.getPrototypeOf(item)
      if (prototype !== Object.prototype && prototype !== null) throw new InvalidReportJsonError('Invalid JSON object in report')
      const entries = Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      return '{' + entries.map(([key, entry]) => JSON.stringify(key) + ':' + encode(entry)).join(',') + '}'
    } finally {
      ancestors.delete(item)
    }
  }
  return encode(value)
}
