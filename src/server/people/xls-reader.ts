// Pure-TypeScript OLE2 Compound Document + BIFF8 (.xls) reader for legacy Excel 97–2003 workbooks.
// Reads shared strings (SST + CONTINUE), LABELSST, LABEL, RK, MULRK, NUMBER, FORMULA (+ STRING), FORMAT/XF dates,
// and MERGEDCELLS — with strict bounds, cycle, and amplification guards against malformed or adversarial files.

export interface SheetCellInfo {
  text: string
  isNumeric: boolean
  rawNumber?: number
  numFmt?: string
}

export interface XlsSheet {
  name: string
  rowCount: number
  columnCount: number
  getCellText(row1: number, col1: number): string
  getCellInfo?(row1: number, col1: number): SheetCellInfo
  nonEmptyRows?(): number[]
}

const OLE2_MAGIC_HEX = 'd0cf11e0a1b11ae1'
const MAX_STREAM_BYTES = 64 * 1024 * 1024
const MAX_SST_STRINGS = 1_000_000
const MAX_MERGES = 50_000
const MAX_BIFF_RECORDS = 2_000_000

const FIXED_TWO_DECIMAL_FMT = /(?:^|;)[^;"]*0\.00(?![0#])/

function decodeRk(rk: number): number {
  let val: number
  if (rk & 0x02) {
    val = rk >> 2
  } else {
    const buf = Buffer.alloc(8)
    buf.writeInt32LE(rk & ~0x03, 4)
    val = buf.readDoubleLE(0)
  }
  if (rk & 0x01) val /= 100
  return val
}

export function formatNumericCell(n: number, numFmt?: string): string {
  if (!Number.isFinite(n)) return ''
  if (numFmt && FIXED_TWO_DECIMAL_FMT.test(numFmt)) return n.toFixed(2)
  if (Number.isInteger(n)) return String(n)
  return String(Number(n.toFixed(6)))
}

function isExcelDateFormat(fmtId: number, fmtStr?: string): boolean {
  if ((fmtId >= 14 && fmtId <= 22) || (fmtId >= 27 && fmtId <= 36) || (fmtId >= 45 && fmtId <= 47) || (fmtId >= 50 && fmtId <= 58)) {
    return true
  }
  if (!fmtStr) return false
  const cleaned = fmtStr
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '')
    .replace(/_./g, '')
  return /[ymd年]/i.test(cleaned)
}

function excelSerialToIso(serial: number, is1904: boolean): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial >= 2_958_466) return null
  const wholeDays = Math.floor(serial)
  // Excel 1900 date system treats 1900 as a leap year (day 60 = 1900-02-29); epoch 1899-12-30 corrects days >= 61.
  const baseMs = is1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)
  const adjustedDays = !is1904 && wholeDays < 60 ? wholeDays + 1 : wholeDays
  const date = new Date(baseMs + adjustedDays * 86_400_000)
  if (!Number.isFinite(date.getTime())) return null
  return date.toISOString().slice(0, 10)
}

function extractWorkbookStream(buf: Buffer): Buffer {
  if (buf.length < 512 || buf.subarray(0, 8).toString('hex') !== OLE2_MAGIC_HEX) {
    throw new Error('无效的 .xls 文件头')
  }
  const sectorShift = buf.readUInt16LE(30)
  const miniSectorShift = buf.readUInt16LE(32)
  if (sectorShift !== 9 && sectorShift !== 12) {
    throw new Error('不支持的 .xls 扇区大小')
  }
  if (miniSectorShift !== 6) {
    throw new Error('不支持的 .xls 微扇区大小')
  }
  const sectorSize = 1 << sectorShift
  const miniSectorSize = 1 << miniSectorShift
  const dirStart = buf.readInt32LE(48)
  const miniCutoff = buf.readUInt32LE(56)
  const miniFatStart = buf.readInt32LE(60)
  const difatStart = buf.readInt32LE(68)
  const difatCount = buf.readUInt32LE(72)
  const sectorOffset = (sec: number) => (sec + 1) * sectorSize
  const maxSectors = Math.max(1, Math.ceil(buf.length / sectorSize) + 2)

  const difat: number[] = []
  for (let i = 0; i < 109; i += 1) {
    const s = buf.readInt32LE(76 + i * 4)
    if (s >= 0 && sectorOffset(s) >= 0 && sectorOffset(s) + sectorSize <= buf.length) {
      difat.push(s)
      if (difat.length >= maxSectors) break
    }
  }
  let nextDifat = difatStart
  const visitedDifat = new Set<number>()
  const difatLimit = Math.min(difatCount, maxSectors)
  for (let c = 0; c < difatLimit && nextDifat >= 0 && difat.length < maxSectors; c += 1) {
    if (visitedDifat.has(nextDifat)) break
    visitedDifat.add(nextDifat)
    const off = sectorOffset(nextDifat)
    if (off < 0 || off + sectorSize > buf.length) break
    const entries = (sectorSize >> 2) - 1
    for (let i = 0; i < entries && difat.length < maxSectors; i += 1) {
      const s = buf.readInt32LE(off + i * 4)
      if (s >= 0 && sectorOffset(s) >= 0 && sectorOffset(s) + sectorSize <= buf.length) difat.push(s)
    }
    nextDifat = buf.readInt32LE(off + entries * 4)
  }

  const fat: number[] = []
  for (const sec of difat) {
    const off = sectorOffset(sec)
    if (off < 0 || off + sectorSize > buf.length) continue
    for (let i = 0; i < sectorSize >> 2; i += 1) fat.push(buf.readInt32LE(off + i * 4))
  }

  const readChain = (startSec: number, size?: number): Buffer => {
    const chunks: Buffer[] = []
    const visited = new Set<number>()
    let sec = startSec
    let totalBytes = 0
    const byteCap = size !== undefined ? Math.min(size, MAX_STREAM_BYTES) : MAX_STREAM_BYTES
    while (sec >= 0 && sec < fat.length && !visited.has(sec)) {
      visited.add(sec)
      const off = sectorOffset(sec)
      if (off < 0 || off + sectorSize > buf.length) break
      chunks.push(buf.subarray(off, off + sectorSize))
      totalBytes += sectorSize
      if (totalBytes >= byteCap) break
      sec = fat[sec]
    }
    const full = Buffer.concat(chunks)
    return size !== undefined ? full.subarray(0, Math.min(size, MAX_STREAM_BYTES)) : full
  }

  const dirStream = readChain(dirStart)
  let rootEntry: { startSec: number; size: number } | null = null
  let workbookEntry: { startSec: number; size: number; isBiff5Name: boolean } | null = null
  for (let off = 0; off + 128 <= dirStream.length; off += 128) {
    const rawNameLen = dirStream.readUInt16LE(off + 64)
    const nameLen = Math.min(rawNameLen, 64)
    const type = dirStream[off + 66]
    if (type === 0 || nameLen < 2) continue
    const name = dirStream.subarray(off, off + nameLen - 2).toString('utf16le')
    const startSec = dirStream.readInt32LE(off + 116)
    const size = dirStream.readUInt32LE(off + 120)
    if (type === 5) rootEntry = { startSec, size }
    if (type === 2) {
      const lower = name.toLowerCase()
      if (lower === 'workbook') workbookEntry = { startSec, size, isBiff5Name: false }
      else if (lower === 'book' && !workbookEntry) workbookEntry = { startSec, size, isBiff5Name: true }
    }
  }
  if (!workbookEntry) throw new Error('未找到 Workbook 流')
  if (workbookEntry.isBiff5Name) throw new Error('不支持旧版 Excel 5.0/95 (.xls) 格式，请另存为 .xlsx 后再导入')
  if (workbookEntry.size > MAX_STREAM_BYTES) throw new Error('工作簿内容过大，超过允许限制')

  if (workbookEntry.size < miniCutoff && rootEntry) {
    const miniStream = readChain(rootEntry.startSec, Math.min(rootEntry.size, MAX_STREAM_BYTES))
    const miniFatBuf = readChain(miniFatStart)
    const miniFat: number[] = []
    for (let i = 0; i < miniFatBuf.length >> 2; i += 1) miniFat.push(miniFatBuf.readInt32LE(i * 4))
    const chunks: Buffer[] = []
    const visitedMini = new Set<number>()
    let sec = workbookEntry.startSec
    let totalMini = 0
    while (sec >= 0 && sec < miniFat.length && !visitedMini.has(sec)) {
      visitedMini.add(sec)
      const mOff = sec * miniSectorSize
      if (mOff < 0 || mOff >= miniStream.length) break
      chunks.push(miniStream.subarray(mOff, mOff + miniSectorSize))
      totalMini += miniSectorSize
      if (totalMini >= workbookEntry.size || totalMini >= MAX_STREAM_BYTES) break
      sec = miniFat[sec]
    }
    return Buffer.concat(chunks).subarray(0, workbookEntry.size)
  }
  return readChain(workbookEntry.startSec, workbookEntry.size)
}

function parseSst(chunks: Buffer[]): string[] {
  if (!chunks.length || chunks[0].length < 8) return []
  const uniqueStrings = chunks[0].readInt32LE(4)
  if (uniqueStrings <= 0) return []
  const stringLimit = Math.min(uniqueStrings, MAX_SST_STRINGS)
  let cIdx = 0
  let pos = 8

  const ensureBytes = (n: number): boolean => {
    while (cIdx < chunks.length && pos + n > chunks[cIdx].length) {
      cIdx += 1
      pos = 0
    }
    return cIdx < chunks.length && pos + n <= chunks[cIdx].length
  }
  const readU8 = (): number | null => {
    if (!ensureBytes(1)) return null
    return chunks[cIdx][pos++]
  }
  const readU16 = (): number | null => {
    if (!ensureBytes(2)) return null
    const v = chunks[cIdx].readUInt16LE(pos)
    pos += 2
    return v
  }
  const readU32 = (): number | null => {
    if (!ensureBytes(4)) return null
    const v = chunks[cIdx].readUInt32LE(pos)
    pos += 4
    return v
  }
  const skipBytes = (count: number) => {
    let rem = count
    while (rem > 0 && cIdx < chunks.length) {
      const avail = chunks[cIdx].length - pos
      if (avail <= 0) { cIdx += 1; pos = 0; continue }
      const take = Math.min(rem, avail)
      pos += take
      rem -= take
    }
  }

  const result: string[] = []
  for (let s = 0; s < stringLimit && cIdx < chunks.length; s += 1) {
    if (!ensureBytes(3)) break
    const charCount = readU16()
    const flags = readU8()
    if (charCount === null || flags === null) break
    let is16Bit = (flags & 0x01) !== 0
    const hasExt = (flags & 0x04) !== 0
    const hasRich = (flags & 0x08) !== 0
    const richRuns = hasRich ? readU16() : 0
    const extSize = hasExt ? readU32() : 0
    if (richRuns === null || extSize === null) break

    let charsRemaining = charCount
    const parts: string[] = []
    while (charsRemaining > 0 && cIdx < chunks.length) {
      let bytesPerChar = is16Bit ? 2 : 1
      let avail = chunks[cIdx].length - pos
      if (avail < bytesPerChar) {
        cIdx += 1
        pos = 0
        if (cIdx >= chunks.length) break
        const contFlags = readU8()
        if (contFlags === null) break
        is16Bit = (contFlags & 0x01) !== 0
        bytesPerChar = is16Bit ? 2 : 1
        avail = chunks[cIdx].length - pos
      }
      const takeChars = Math.min(charsRemaining, Math.floor(avail / bytesPerChar))
      if (takeChars <= 0) break
      const byteLen = takeChars * bytesPerChar
      const slice = chunks[cIdx].subarray(pos, pos + byteLen)
      parts.push(is16Bit ? slice.toString('utf16le') : slice.toString('latin1'))
      pos += byteLen
      charsRemaining -= takeChars
    }
    skipBytes(richRuns * 4 + extSize)
    result.push(parts.join(''))
  }
  return result
}

function readBiffString(buf: Buffer, offset: number): string {
  if (offset + 3 > buf.length) return ''
  const charCount = buf.readUInt16LE(offset)
  const flags = buf[offset + 2]
  const is16Bit = (flags & 0x01) !== 0
  const hasExt = (flags & 0x04) !== 0
  const hasRich = (flags & 0x08) !== 0
  let pos = offset + 3
  if (hasRich) pos += 2
  if (hasExt) pos += 4
  if (pos >= buf.length) return ''
  const byteLen = Math.min(charCount * (is16Bit ? 2 : 1), buf.length - pos)
  const slice = buf.subarray(pos, pos + byteLen)
  return is16Bit ? slice.toString('utf16le') : slice.toString('latin1')
}

export function readXlsWorkbook(fileBuf: Buffer): XlsSheet[] {
  const wb = extractWorkbookStream(fileBuf)
  const records: { id: number; data: Buffer }[] = []
  let pos = 0
  while (pos + 4 <= wb.length && records.length < MAX_BIFF_RECORDS) {
    const id = wb.readUInt16LE(pos)
    const len = wb.readUInt16LE(pos + 2)
    if (pos + 4 + len > wb.length) break
    records.push({ id, data: wb.subarray(pos + 4, pos + 4 + len) })
    pos += 4 + len
  }

  // First pass: verify BIFF8, reject encrypted workbooks, collect DATEMODE, FORMAT, XF, and SST (+ CONTINUE).
  let sst: string[] = []
  let is1904 = false
  const formatStrings = new Map<number, string>()
  const xfFmtIds: number[] = []
  const sheetNames: string[] = []
  let sawGlobalsBof = false
  for (let i = 0; i < records.length; i += 1) {
    const { id, data } = records[i]
    if (id === 0x002f) {
      throw new Error('不支持已加密的 .xls 文件，请解密后另存为 .xlsx 再导入')
    }
    if (id === 0x0809 && data.length >= 4 && !sawGlobalsBof) {
      const vers = data.readUInt16LE(0)
      const substreamType = data.readUInt16LE(2)
      if (substreamType === 0x0005) {
        sawGlobalsBof = true
        if (vers !== 0x0600) throw new Error('不支持旧版 Excel 5.0/95 (.xls) 格式，请另存为 .xlsx 后再导入')
      }
    } else if (id === 0x0085 && data.length >= 8) {
      // BOUNDSHEET: byte 5 is sheet type (0x00 = worksheet), byte 6 is cch (1-byte length), byte 7 is flags
      const sheetType = data[5]
      if (sheetType === 0x00) {
        const cch = data[6]
        const isUnicode = (data[7] & 0x01) !== 0
        const nameBytes = isUnicode ? cch * 2 : cch
        if (8 + nameBytes <= data.length) {
          const name = isUnicode
            ? data.subarray(8, 8 + nameBytes).toString('utf16le')
            : data.subarray(8, 8 + nameBytes).toString('latin1')
          sheetNames.push(name)
        }
      }
    } else if (id === 0x0022 && data.length >= 2) {
      is1904 = data.readUInt16LE(0) === 1
    } else if (id === 0x041e && data.length >= 5) {
      const fmtId = data.readUInt16LE(0)
      formatStrings.set(fmtId, readBiffString(data, 2))
    } else if (id === 0x00e0 && data.length >= 4) {
      xfFmtIds.push(data.readUInt16LE(2))
    } else if (id === 0x00fc && sst.length === 0) {
      const chunks = [data]
      while (i + 1 < records.length && records[i + 1].id === 0x003c) {
        i += 1
        chunks.push(records[i].data)
      }
      sst = parseSst(chunks)
    }
  }

  const numericCell = (num: number, xfIndex: number): SheetCellInfo => {
    const fmtId = xfIndex >= 0 && xfIndex < xfFmtIds.length ? xfFmtIds[xfIndex] : 0
    const fmtStr = formatStrings.get(fmtId)
    if (isExcelDateFormat(fmtId, fmtStr)) {
      const iso = excelSerialToIso(num, is1904)
      if (iso) return { text: iso, isNumeric: false, ...(fmtStr ? { numFmt: fmtStr } : {}) }
    }
    return { text: formatNumericCell(num, fmtStr), isNumeric: true, rawNumber: num, ...(fmtStr ? { numFmt: fmtStr } : {}) }
  }

  // Second pass: read worksheets (BOF 0x0809 with substream type 0x0010)
  const sheets: XlsSheet[] = []
  let inSheet = false
  let cells = new Map<string, SheetCellInfo>()
  let rowSet = new Set<number>()
  let merges: { r1: number; r2: number; c1: number; c2: number }[] = []
  let maxRow = 0
  let maxCol = 0
  let pendingFormulaCell: { r: number; c: number } | null = null

  const setCellInfo = (r0: number, c0: number, info: SheetCellInfo) => {
    const r = r0 + 1
    const c = c0 + 1
    if (r > maxRow) maxRow = r
    if (c > maxCol) maxCol = c
    cells.set(`${r}:${c}`, info)
    if (info.text !== '') rowSet.add(r)
  }
  const setTextCell = (r0: number, c0: number, val: string) => setCellInfo(r0, c0, { text: val, isNumeric: false })

  const flushSheet = () => {
    if (!inSheet) return
    const cellMap = cells
    const nonEmpty = [...rowSet].sort((a, b) => a - b)
    // Keep only merges whose master cell actually has a value — zero O(rows*cols) Map amplification!
    const activeMerges = merges
      .filter(m => m.r1 <= m.r2 && m.c1 <= m.c2 && cellMap.has(`${m.r1}:${m.c1}`))
      .map(m => ({ ...m, masterKey: `${m.r1}:${m.c1}` }))
    const rCount = maxRow
    const cCount = maxCol
    const lookup = (row1: number, col1: number): SheetCellInfo => {
      const direct = cellMap.get(`${row1}:${col1}`)
      if (direct) return direct
      for (const m of activeMerges) {
        if (row1 >= m.r1 && row1 <= m.r2 && col1 >= m.c1 && col1 <= m.c2) {
          return cellMap.get(m.masterKey) ?? { text: '', isNumeric: false }
        }
      }
      return { text: '', isNumeric: false }
    }
    sheets.push({
      name: sheetNames[sheets.length] ?? `工作表${sheets.length + 1}`,
      rowCount: rCount,
      columnCount: cCount,
      getCellText(row1: number, col1: number): string {
        return lookup(row1, col1).text
      },
      getCellInfo(row1: number, col1: number): SheetCellInfo {
        return lookup(row1, col1)
      },
      nonEmptyRows() {
        return nonEmpty
      },
    })
    inSheet = false
  }

  for (const { id, data } of records) {
    if (id === 0x0809 && data.length >= 4) {
      flushSheet()
      const vers = data.readUInt16LE(0)
      const substreamType = data.readUInt16LE(2)
      if (substreamType === 0x0010) {
        if (vers !== 0x0600) throw new Error('不支持旧版 Excel 5.0/95 (.xls) 格式，请另存为 .xlsx 后再导入')
        inSheet = true
        cells = new Map()
        rowSet = new Set()
        merges = []
        maxRow = 0
        maxCol = 0
        pendingFormulaCell = null
      }
      continue
    }
    if (!inSheet) continue
    if (id === 0x000a) {
      flushSheet()
      continue
    }
    if (id === 0x0207 && pendingFormulaCell) {
      setTextCell(pendingFormulaCell.r, pendingFormulaCell.c, readBiffString(data, 0))
      pendingFormulaCell = null
      continue
    }
    if (id !== 0x04bc && id !== 0x0221) pendingFormulaCell = null

    if (id === 0x00fd && data.length >= 10) {
      // LABELSST
      const r = data.readUInt16LE(0)
      const c = data.readUInt16LE(2)
      const sstIdx = data.readUInt32LE(6)
      setTextCell(r, c, sst[sstIdx] ?? '')
    } else if (id === 0x0204 && data.length >= 8) {
      // LABEL
      const r = data.readUInt16LE(0)
      const c = data.readUInt16LE(2)
      setTextCell(r, c, readBiffString(data, 6))
    } else if (id === 0x027e && data.length >= 10) {
      // RK
      const r = data.readUInt16LE(0)
      const c = data.readUInt16LE(2)
      const xf = data.readUInt16LE(4)
      setCellInfo(r, c, numericCell(decodeRk(data.readInt32LE(6)), xf))
    } else if (id === 0x00bd && data.length >= 6) {
      // MULRK
      const r = data.readUInt16LE(0)
      const firstCol = data.readUInt16LE(2)
      const lastCol = data.readUInt16LE(data.length - 2)
      let off = 4
      for (let c = firstCol; c <= lastCol && off + 6 <= data.length - 2; c += 1, off += 6) {
        const xf = data.readUInt16LE(off)
        setCellInfo(r, c, numericCell(decodeRk(data.readInt32LE(off + 2)), xf))
      }
    } else if (id === 0x0203 && data.length >= 14) {
      // NUMBER
      const r = data.readUInt16LE(0)
      const c = data.readUInt16LE(2)
      const xf = data.readUInt16LE(4)
      setCellInfo(r, c, numericCell(data.readDoubleLE(6), xf))
    } else if (id === 0x0006 && data.length >= 14) {
      // FORMULA
      const r = data.readUInt16LE(0)
      const c = data.readUInt16LE(2)
      const xf = data.readUInt16LE(4)
      if (data.readUInt16LE(12) === 0xffff) {
        if (data[6] === 0) pendingFormulaCell = { r, c }
      } else {
        setCellInfo(r, c, numericCell(data.readDoubleLE(6), xf))
      }
    } else if (id === 0x00e5 && data.length >= 2) {
      // MERGEDCELLS
      const count = data.readUInt16LE(0)
      for (let i = 0; i < count && 2 + (i + 1) * 8 <= data.length && merges.length < MAX_MERGES; i += 1) {
        const base = 2 + i * 8
        const r1 = data.readUInt16LE(base) + 1
        const r2 = data.readUInt16LE(base + 2) + 1
        const c1 = data.readUInt16LE(base + 4) + 1
        const c2 = data.readUInt16LE(base + 6) + 1
        if (r1 <= r2 && c1 <= c2) merges.push({ r1, r2, c1, c2 })
      }
    }
  }
  flushSheet()
  return sheets
}
