import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import { Duplex } from 'node:stream'

class MemoryConnection extends Duplex {
  readonly chunks: Buffer[] = []
  _read(): void {}
  _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    this.chunks.push(Buffer.from(chunk))
    done()
  }
  setTimeout(): this { return this }
  setNoDelay(): this { return this }
  destroySoon(): void { this.end() }
}

export async function request(app: RequestListener, method: string, path: string,
  headers: Record<string, string> = {}, body: string | Buffer = '') {
  const server = createServer(app)
  const connection = new MemoryConnection()
  const timeout = setTimeout(() => connection.destroy(new Error('HTTP fixture did not finish')), 3000)
  const finished = once(connection, 'finish')
  try {
    server.emit('connection', connection)
    const requestHeaders = {
      Host: 'platform-fixture.invalid', Connection: 'close', ...headers,
      ...(body ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}),
    }
    const lines = Object.entries(requestHeaders).map(([key, value]) => key + ': ' + value)
    // A Buffer body is sent byte for byte (binary uploads); a string body is sent as UTF-8.
    connection.push(Buffer.concat([Buffer.from([method + ' ' + path + ' HTTP/1.1', ...lines, '', ''].join('\r\n')), Buffer.isBuffer(body) ? body : Buffer.from(body)]))
    await finished
    const raw = Buffer.concat(connection.chunks)
    const headerEnd = raw.indexOf('\r\n\r\n')
    assert.ok(headerEnd > 0)
    const [status, ...headerLines] = raw.toString('utf8', 0, headerEnd).split('\r\n')
    const payload = raw.subarray(headerEnd + 4)
    const fields = new Map(headerLines.map(line => {
      const cut = line.indexOf(':')
      return [line.slice(0, cut).toLowerCase(), line.slice(cut + 1).trim()]
    }))
    const type = fields.get('content-type')
    const responseBody = type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ? payload
      : type?.startsWith('application/json') ? JSON.parse(payload.toString('utf8')) : payload.toString('utf8') || undefined
    return { status: Number(status.split(' ')[1]), headers: fields, body: responseBody, raw: payload }
  } finally {
    clearTimeout(timeout)
    connection.destroy()
  }
}
