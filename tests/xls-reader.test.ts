import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readXlsWorkbook } from '../src/server/people/xls-reader.js'

function rec(id: number, data: Buffer): Buffer {
  const h = Buffer.alloc(4)
  h.writeUInt16LE(id, 0)
  h.writeUInt16LE(data.length, 2)
  return Buffer.concat([h, data])
}

function bof(substreamType: number, version = 0x0600): Buffer {
  const b = Buffer.alloc(16)
  b.writeUInt16LE(version, 0)
  b.writeUInt16LE(substreamType, 2)
  return rec(0x0809, b)
}

function eof(): Buffer { return rec(0x000a, Buffer.alloc(0)) }

function biffString(text: string): Buffer {
  const utf16 = Buffer.from(text, 'utf16le')
  const h = Buffer.alloc(3)
  h.writeUInt16LE(text.length, 0)
  h[2] = 0x01
  return Buffer.concat([h, utf16])
}

function labelCell(r: number, c: number, text: string): Buffer {
  const h = Buffer.alloc(6)
  h.writeUInt16LE(r, 0)
  h.writeUInt16LE(c, 2)
  return rec(0x0204, Buffer.concat([h, biffString(text)]))
}

function numberCell(r: number, c: number, xf: number, value: number): Buffer {
  const b = Buffer.alloc(14)
  b.writeUInt16LE(r, 0)
  b.writeUInt16LE(c, 2)
  b.writeUInt16LE(xf, 4)
  b.writeDoubleLE(value, 6)
  return rec(0x0203, b)
}

function xfRec(fmtId: number): Buffer {
  const b = Buffer.alloc(20)
  b.writeUInt16LE(fmtId, 2)
  return rec(0x00e0, b)
}

function formatRec(fmtId: number, fmtStr: string): Buffer {
  const h = Buffer.alloc(2)
  h.writeUInt16LE(fmtId, 0)
  return rec(0x041e, Buffer.concat([h, biffString(fmtStr)]))
}

function mergeRec(ranges: [number, number, number, number][]): Buffer {
  const b = Buffer.alloc(2 + ranges.length * 8)
  b.writeUInt16LE(ranges.length, 0)
  ranges.forEach(([r1, r2, c1, c2], idx) => {
    const off = 2 + idx * 8
    b.writeUInt16LE(r1, off)
    b.writeUInt16LE(r2, off + 2)
    b.writeUInt16LE(c1, off + 4)
    b.writeUInt16LE(c2, off + 6)
  })
  return rec(0x00e5, b)
}

function buildOle2(wbStream: Buffer, options: {
  streamName?: string
  sectorShift?: number
  difatStart?: number
  difatCount?: number
  extraSector?: Buffer
} = {}): Buffer {
  const sectorSize = 512
  const wbSectors = Math.max(1, Math.ceil(wbStream.length / sectorSize))
  const padStream = Buffer.alloc(wbSectors * sectorSize)
  wbStream.copy(padStream)

  // Sector 0: FAT, Sector 1: Directory, Sectors 2..(2+wbSectors-1): Workbook, optional extra sector after
  const fat = Buffer.alloc(sectorSize, 0xff)
  fat.writeInt32LE(-3, 0) // FATSEC
  fat.writeInt32LE(-2, 4) // dir EOC
  for (let i = 0; i < wbSectors; i += 1) {
    fat.writeInt32LE(i + 1 < wbSectors ? 2 + i + 1 : -2, (2 + i) * 4)
  }

  const dir = Buffer.alloc(sectorSize)
  const writeEntry = (idx: number, name: string, type: number, startSec: number, size: number) => {
    const off = idx * 128
    const nbuf = Buffer.from(name + '\0', 'utf16le')
    nbuf.copy(dir, off)
    dir.writeUInt16LE(nbuf.length, off + 64)
    dir[off + 66] = type
    dir.writeInt32LE(-1, off + 68)
    dir.writeInt32LE(-1, off + 72)
    dir.writeInt32LE(idx === 0 ? 1 : -1, off + 76)
    dir.writeInt32LE(startSec, off + 116)
    dir.writeUInt32LE(size, off + 120)
  }
  writeEntry(0, 'Root Entry', 5, -2, 0)
  writeEntry(1, options.streamName ?? 'Workbook', 2, 2, wbStream.length)

  const header = Buffer.alloc(sectorSize, 0xff)
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(header, 0)
  header.writeUInt16LE(0x003e, 24)
  header.writeUInt16LE(0x0003, 26)
  header.writeUInt16LE(0xfffe, 28)
  header.writeUInt16LE(options.sectorShift ?? 9, 30)
  header.writeUInt16LE(6, 32)
  header.writeUInt32LE(1, 44)
  header.writeInt32LE(1, 48) // dirStart = 1
  header.writeUInt32LE(0, 56) // miniCutoff = 0 (always regular FAT)
  header.writeInt32LE(-2, 60)
  header.writeUInt32LE(0, 64)
  header.writeInt32LE(options.difatStart ?? -2, 68)
  header.writeUInt32LE(options.difatCount ?? 0, 72)
  header.writeInt32LE(0, 76) // FAT sector 0

  return Buffer.concat([header, fat, dir, padStream, ...(options.extraSector ? [options.extraSector] : [])])
}

test('xls-reader reads BIFF8 text, dates via FORMAT/XF, 0.00 numeric formatting and merges safely', () => {
  // Excel serial 33086 = 1990-08-01
  const wb = Buffer.concat([
    bof(0x0005),
    formatRec(164, '0.00'),
    xfRec(0),   // xf 0: General
    xfRec(14),  // xf 1: Built-in Date
    xfRec(164), // xf 2: 0.00
    eof(),
    bof(0x0010),
    labelCell(0, 0, '姓名'),
    labelCell(1, 0, '虚构甲'),
    numberCell(1, 1, 1, 33086),
    numberCell(1, 2, 2, 1990.1),
    numberCell(1, 3, 0, 1990.1),
    mergeRec([[0, 0, 0, 1], [0, 65535, 5, 255]]),
    eof(),
  ])
  const t0 = Date.now()
  const sheets = readXlsWorkbook(buildOle2(wb))
  assert.ok(Date.now() - t0 < 500, 'huge MERGEDCELLS range does not hang or allocate millions of keys')
  assert.equal(sheets.length, 1)
  assert.equal(sheets[0].getCellText(1, 1), '姓名')
  assert.equal(sheets[0].getCellText(1, 2), '姓名', 'merged header reads master cell')
  assert.equal(sheets[0].getCellText(2, 1), '虚构甲')
  assert.deepEqual(sheets[0].getCellInfo?.(2, 2), { text: '1990-08-01', isNumeric: false })
  assert.deepEqual(sheets[0].getCellInfo?.(2, 3), { text: '1990.10', isNumeric: true, rawNumber: 1990.1, numFmt: '0.00' })
  assert.deepEqual(sheets[0].getCellInfo?.(2, 4), { text: '1990.1', isNumeric: true, rawNumber: 1990.1 })
})

test('xls-reader defends against odd-aligned UTF-16 SST loops, DIFAT self-loops, short buffers, bad shifts, BIFF5 and encrypted files', () => {
  // 1. Odd-aligned UTF-16 SST chunk (1 byte left before CONTINUE) must terminate cleanly without hanging.
  const sstBody = Buffer.alloc(12)
  sstBody.writeInt32LE(1, 0)
  sstBody.writeInt32LE(1, 4)
  sstBody.writeUInt16LE(2, 8) // 2 UTF-16 chars
  sstBody[10] = 0x01 // is16Bit = true
  sstBody[11] = 0x41 // only 1 stray byte left in chunk!
  const oddWb = Buffer.concat([bof(0x0005), rec(0x00fc, sstBody), eof(), bof(0x0010), eof()])
  const t0 = Date.now()
  assert.equal(readXlsWorkbook(buildOle2(oddWb)).length, 1)
  assert.ok(Date.now() - t0 < 500)

  // 2. DIFAT self-loop with difatCount = 0xffffffff must terminate immediately.
  const loopSector = Buffer.alloc(512, 0)
  loopSector.writeInt32LE(3, 508) // points back to sector 3 itself
  const difatBuf = buildOle2(Buffer.concat([bof(0x0005), eof(), bof(0x0010), eof()]), {
    difatStart: 3, difatCount: 0xffffffff, extraSector: loopSector,
  })
  const t1 = Date.now()
  assert.equal(readXlsWorkbook(difatBuf).length, 1)
  assert.ok(Date.now() - t1 < 500)

  // 3. Short buffer & invalid sector shift throw clean errors.
  assert.throws(() => readXlsWorkbook(Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(32)])), /文件头/)
  assert.throws(() => readXlsWorkbook(buildOle2(Buffer.concat([bof(0x0005), eof()]), { sectorShift: 31 })), /扇区大小/)

  // 4. Encrypted (FILEPASS) and BIFF5 workbooks are rejected cleanly.
  assert.throws(() => readXlsWorkbook(buildOle2(Buffer.concat([bof(0x0005), rec(0x002f, Buffer.alloc(6)), eof()]))), /已加密/)
  assert.throws(() => readXlsWorkbook(buildOle2(Buffer.concat([bof(0x0005, 0x0500), eof()]))), /旧版 Excel 5\.0/)
  assert.throws(() => readXlsWorkbook(buildOle2(Buffer.concat([bof(0x0005), eof()]), { streamName: 'Book' })), /旧版 Excel 5\.0/)
})
