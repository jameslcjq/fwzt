// Zero-dependency pure-TypeScript OLE2 Compound Binary + BIFF8 (.xls) writer dedicated to the
// official ICBC batch payroll template ("工行" worksheet, 6 fixed columns, G2:G68 merged note box,
// text "@" card column with yellow highlight on missing cards, "0.00" numeric amounts, frozen top row).

export interface IcbcXlsRow {
  name: string
  cardNo: string
  amountCents: number
  remark?: string
}

export const ICBC_SHEET_NAME = '工行'

export const ICBC_HEADERS: readonly string[] = [
  '姓名\n(不超过60个字节)',
  '卡号\n(14-19位数字)',
  '应处理金额\n(必输，必须小于1亿)',
  '备注\n(不超过12个字节)',
  '实处理金额',
  '处理标志',
]

export const ICBC_INSTRUCTION_NOTE =
  '\n填写说明：\n' +
  '1.请不要更改模板结构，自行添加列。\n' +
  '2.有效数据行之间请不要留空行。\n' +
  '3.最后一条有效数据后请留空行，不要添加任何数据。\n' +
  '4.“实处理金额”和“处理标志”两列请不要手工添加任何数据。'

const MAX_BIFF_PAYLOAD = 8224

function biffRec(opcode: number, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(4 + payload.length)
  out.writeUInt16LE(opcode, 0)
  out.writeUInt16LE(payload.length, 2)
  payload.copy(out, 4)
  return out
}

// BIFF8 Unicode string with 16-bit character length (used in SST, FORMAT).
function encodeBiffUnicode16(text: string): Buffer {
  const utf16 = Buffer.from(text, 'utf16le')
  const out = Buffer.allocUnsafe(3 + utf16.length)
  out.writeUInt16LE(text.length, 0)
  out.writeUInt8(0x01, 2) // fHighByte = 1 (UTF-16LE)
  utf16.copy(out, 3)
  return out
}

// BIFF8 Short Unicode string with 8-bit character length (used in FONT, BOUNDSHEET).
function encodeBiffUnicode8(text: string): Buffer {
  const utf16 = Buffer.from(text, 'utf16le')
  const out = Buffer.allocUnsafe(2 + utf16.length)
  out.writeUInt8(text.length, 0)
  out.writeUInt8(0x01, 1) // fHighByte = 1 (UTF-16LE)
  utf16.copy(out, 2)
  return out
}

function buildFontRecord(name: string, heightTwips: number, bold: boolean): Buffer {
  const nameBuf = encodeBiffUnicode8(name)
  const payload = Buffer.alloc(14 + nameBuf.length)
  payload.writeUInt16LE(heightTwips, 0)
  payload.writeUInt16LE(0x0000, 2) // grbit
  payload.writeUInt16LE(0x7fff, 4) // icv automatic
  payload.writeUInt16LE(bold ? 700 : 400, 6) // bls
  payload.writeUInt16LE(0, 8) // sss
  payload.writeUInt8(0, 10) // uls
  payload.writeUInt8(0, 11) // bFamily
  payload.writeUInt8(134, 12) // bCharSet = GB2312_CHARSET
  payload.writeUInt8(0, 13)
  nameBuf.copy(payload, 14)
  return biffRec(0x0031, payload)
}

function buildFormatRecord(fmtIdx: number, fmtStr: string): Buffer {
  const strBuf = encodeBiffUnicode16(fmtStr)
  const payload = Buffer.allocUnsafe(2 + strBuf.length)
  payload.writeUInt16LE(fmtIdx, 0)
  strBuf.copy(payload, 2)
  return biffRec(0x041e, payload)
}

interface XfOptions {
  isStyle?: boolean
  fontIdx?: number
  fmtIdx?: number
  hAlign?: 1 | 2 | 3 // 1=left, 2=center, 3=right
  vAlign?: 0 | 1 | 2 // 0=top, 1=center, 2=bottom
  wrap?: boolean
  thinBorder?: boolean
  bgColorIdx?: number // BIFF8 palette color index (e.g. 0x0d=yellow, 0x1f=ice_blue, 0x2d=rose)
}

function buildXfRecord(opts: XfOptions): Buffer {
  const payload = Buffer.alloc(20)
  const fontIdx = opts.fontIdx ?? 0
  const fmtIdx = opts.fmtIdx ?? 0
  const isStyle = opts.isStyle === true

  payload.writeUInt16LE(fontIdx, 0)
  payload.writeUInt16LE(fmtIdx, 2)
  // Type & parent XF: style XF sets bit 2 (0x0004) and parent 0xFFF; cell XF has parent 0.
  payload.writeUInt16LE(isStyle ? 0xfff5 : 0x0001, 4)

  const hAlign = opts.hAlign ?? 0
  const vAlign = opts.vAlign ?? 1
  const wrap = opts.wrap ? 0x08 : 0
  payload.writeUInt8((hAlign & 0x07) | wrap | ((vAlign & 0x07) << 4), 6)
  payload.writeUInt8(0x00, 7) // rotation 0

  // Indent / attribute flags: enable format, font, alignment, border, pattern bits for cell XFs.
  payload.writeUInt8(0x00, 8)
  payload.writeUInt8(isStyle ? 0x00 : 0xfc, 9)

  // Borders: thin (1) on all 4 sides when requested.
  if (opts.thinBorder) {
    payload.writeUInt16LE(0x1111, 10) // left=1, right=1, top=1, bottom=1
    payload.writeUInt16LE(0x0000, 12) // left/right color auto (0x40 -> use 0x0040?)
    // Actually palette index 0x40 = system foreground (black):
    payload.writeUInt16LE(0x2040, 12) // leftColor=0x40 (bits 0..6), rightColor=0x40 (bits 7..13)
    const topBottomColors = (0x40) | (0x40 << 7)
    const pattern = opts.bgColorIdx !== undefined ? (1 << 26) : 0
    payload.writeUInt32LE((topBottomColors | pattern) >>> 0, 14)
  } else {
    payload.writeUInt16LE(0x0000, 10)
    payload.writeUInt16LE(0x0000, 12)
    const pattern = opts.bgColorIdx !== undefined ? (1 << 26) : 0
    payload.writeUInt32LE(pattern >>> 0, 14)
  }

  if (opts.bgColorIdx !== undefined) {
    // Solid fill foreground color in bits 0..6, background automatic 0x41 in bits 7..13.
    payload.writeUInt16LE((opts.bgColorIdx & 0x7f) | (0x41 << 7), 18)
  } else {
    payload.writeUInt16LE(0x20c0, 18) // icvFore=0x40, icvBack=0x41
  }
  return biffRec(0x00e0, payload)
}

class SharedStringTable {
  private readonly indexByText = new Map<string, number>()
  private readonly list: string[] = []
  private totalRefs = 0

  add(text: string): number {
    this.totalRefs += 1
    const existing = this.indexByText.get(text)
    if (existing !== undefined) return existing
    const idx = this.list.length
    this.indexByText.set(text, idx)
    this.list.push(text)
    return idx
  }

  buildRecords(): Buffer[] {
    const records: Buffer[] = []
    let currentOpcode = 0x00fc // SST
    let chunks: Buffer[] = []
    let currentLen = 0

    const header = Buffer.allocUnsafe(8)
    header.writeUInt32LE(this.totalRefs, 0)
    header.writeUInt32LE(this.list.length, 4)
    chunks.push(header)
    currentLen = 8

    const flush = () => {
      records.push(biffRec(currentOpcode, Buffer.concat(chunks)))
      currentOpcode = 0x003c // CONTINUE
      chunks = []
      currentLen = 0
    }

    for (const text of this.list) {
      const encoded = encodeBiffUnicode16(text)
      // Keep every whole string inside one record (ICBC strings are all short, <= 200 chars).
      if (currentLen + encoded.length > MAX_BIFF_PAYLOAD && chunks.length > 0) {
        flush()
      }
      chunks.push(encoded)
      currentLen += encoded.length
    }
    flush()
    return records
  }
}

function buildRowRecord(row0: number, firstCol: number, lastColExclusive: number, heightTwips: number): Buffer {
  const payload = Buffer.alloc(16)
  payload.writeUInt16LE(row0, 0)
  payload.writeUInt16LE(firstCol, 2)
  payload.writeUInt16LE(lastColExclusive, 4)
  payload.writeUInt16LE(heightTwips, 6)
  payload.writeUInt16LE(0, 8)
  payload.writeUInt16LE(0, 10)
  // fUnsynced (0x0040) + standard default flags (0x0100) so custom row height is respected.
  payload.writeUInt16LE(0x0140, 12)
  payload.writeUInt16LE(0x000f, 14)
  return biffRec(0x0208, payload)
}

function buildColInfoRecord(firstCol: number, lastCol: number, widthChars: number, xfIdx = 15): Buffer {
  const payload = Buffer.alloc(12)
  payload.writeUInt16LE(firstCol, 0)
  payload.writeUInt16LE(lastCol, 2)
  payload.writeUInt16LE(Math.min(65535, Math.round(widthChars * 256)), 4)
  payload.writeUInt16LE(xfIdx, 6)
  payload.writeUInt16LE(0x0002, 8) // userSet
  payload.writeUInt16LE(0, 10)
  return biffRec(0x007d, payload)
}

function buildLabelSst(row0: number, col0: number, xfIdx: number, sstIdx: number): Buffer {
  const payload = Buffer.allocUnsafe(10)
  payload.writeUInt16LE(row0, 0)
  payload.writeUInt16LE(col0, 2)
  payload.writeUInt16LE(xfIdx, 4)
  payload.writeUInt32LE(sstIdx, 6)
  return biffRec(0x00fd, payload)
}

function buildNumberCell(row0: number, col0: number, xfIdx: number, value: number): Buffer {
  const payload = Buffer.allocUnsafe(14)
  payload.writeUInt16LE(row0, 0)
  payload.writeUInt16LE(col0, 2)
  payload.writeUInt16LE(xfIdx, 4)
  payload.writeDoubleLE(value, 6)
  return biffRec(0x0203, payload)
}

function buildBlankCell(row0: number, col0: number, xfIdx: number): Buffer {
  const payload = Buffer.allocUnsafe(6)
  payload.writeUInt16LE(row0, 0)
  payload.writeUInt16LE(col0, 2)
  payload.writeUInt16LE(xfIdx, 4)
  return biffRec(0x0201, payload)
}

function buildMergedCellsRecord(ranges: readonly [number, number, number, number][]): Buffer {
  const payload = Buffer.allocUnsafe(2 + ranges.length * 8)
  payload.writeUInt16LE(ranges.length, 0)
  ranges.forEach(([r1, r2, c1, c2], idx) => {
    const off = 2 + idx * 8
    payload.writeUInt16LE(r1, off)
    payload.writeUInt16LE(r2, off + 2)
    payload.writeUInt16LE(c1, off + 4)
    payload.writeUInt16LE(c2, off + 6)
  })
  return biffRec(0x00e5, payload)
}

function buildBofRecord(substreamType: 0x0005 | 0x0010): Buffer {
  const payload = Buffer.alloc(16)
  payload.writeUInt16LE(0x0600, 0) // BIFF8
  payload.writeUInt16LE(substreamType, 2) // 0x0005 = Workbook Globals, 0x0010 = Worksheet
  payload.writeUInt16LE(0x0dbba & 0xffff, 4)
  payload.writeUInt16LE(0x07cc, 6)
  payload.writeUInt32LE(0x00000041, 8)
  payload.writeUInt32LE(0x00000006, 12)
  return biffRec(0x0809, payload)
}

function buildEofRecord(): Buffer {
  return biffRec(0x000a, Buffer.alloc(0))
}

// Wraps a single "Workbook" stream inside a standard OLE2 Compound Binary File (512-byte sectors).
// Stream is padded to at least 4096 bytes so it uses regular FAT sectors (avoiding MiniFAT overhead).
function wrapOle2Workbook(workbookStream: Buffer): Buffer {
  const SECTOR_SIZE = 512
  const MIN_REGULAR_STREAM = 4096
  const ENDOFCHAIN = 0xfffffffe
  const FREESECT = 0xffffffff
  const FATSECT = 0xfffffffd

  const streamLen = Math.max(workbookStream.length, MIN_REGULAR_STREAM)
  const paddedStream = Buffer.alloc(Math.ceil(streamLen / SECTOR_SIZE) * SECTOR_SIZE)
  workbookStream.copy(paddedStream, 0)
  const wbSectorCount = paddedStream.length / SECTOR_SIZE

  // Sector layout:
  //   0 .. wbSectorCount-1         : Workbook stream
  //   wbSectorCount                : Directory sector (1 sector = 4 entries, we use Root Entry + Workbook)
  //   wbSectorCount + 1 .. +fatCnt : FAT sector(s)
  const dirSector = wbSectorCount
  let fatSectorCount = 1
  while (true) {
    const totalSectors = wbSectorCount + 1 + fatSectorCount
    const neededFat = Math.ceil(totalSectors / 128)
    if (neededFat === fatSectorCount) break
    fatSectorCount = neededFat
  }
  if (fatSectorCount > 109) {
    throw new Error('工行代发文件过大，超出标准单表上限')
  }
  const firstFatSector = dirSector + 1
  const totalSectors = firstFatSector + fatSectorCount

  // Header sector (512 bytes)
  const header = Buffer.alloc(SECTOR_SIZE, 0)
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0)
  header.writeUInt16LE(0x003e, 24) // MinorVersion
  header.writeUInt16LE(0x0003, 26) // MajorVersion (v3, 512-byte sectors)
  header.writeUInt16LE(0xfffe, 28) // ByteOrder (little-endian)
  header.writeUInt16LE(0x0009, 30) // SectorShift (2^9 = 512)
  header.writeUInt16LE(0x0006, 32) // MiniSectorShift (2^6 = 64)
  header.writeUInt32LE(0, 40) // csectDir (0 for v3)
  header.writeUInt32LE(fatSectorCount, 44) // csectFat
  header.writeUInt32LE(dirSector, 48) // sectDirStart
  header.writeUInt32LE(0, 52) // signature
  header.writeUInt32LE(MIN_REGULAR_STREAM, 56) // ulMiniSectorCutoff
  header.writeUInt32LE(ENDOFCHAIN, 60) // sectMiniFatStart
  header.writeUInt32LE(0, 64) // csectMiniFat
  header.writeUInt32LE(ENDOFCHAIN, 68) // sectDifStart
  header.writeUInt32LE(0, 72) // csectDif
  for (let i = 0; i < 109; i += 1) {
    header.writeUInt32LE(i < fatSectorCount ? firstFatSector + i : FREESECT, 76 + i * 4)
  }

  // Directory sector (512 bytes = 4 x 128-byte entries)
  const dir = Buffer.alloc(SECTOR_SIZE, 0)
  const writeDirEntry = (
    slot: number,
    name: string,
    objType: number,
    leftSid: number,
    rightSid: number,
    childSid: number,
    startSector: number,
    size: number,
  ) => {
    const off = slot * 128
    const utf16 = Buffer.from(name + '\0', 'utf16le')
    utf16.copy(dir, off)
    dir.writeUInt16LE(utf16.length, off + 64)
    dir.writeUInt8(objType, off + 66) // 5 = Root Storage, 2 = Stream
    dir.writeUInt8(1, off + 67) // color = black
    dir.writeUInt32LE(leftSid >>> 0, off + 68)
    dir.writeUInt32LE(rightSid >>> 0, off + 72)
    dir.writeUInt32LE(childSid >>> 0, off + 76)
    dir.writeUInt32LE(startSector >>> 0, off + 116)
    dir.writeUInt32LE(size >>> 0, off + 120)
  }
  writeDirEntry(0, 'Root Entry', 5, FREESECT, FREESECT, 1, ENDOFCHAIN, 0)
  writeDirEntry(1, 'Workbook', 2, FREESECT, FREESECT, FREESECT, 0, streamLen)

  // FAT sector(s)
  const fat = Buffer.alloc(fatSectorCount * SECTOR_SIZE, 0xff)
  for (let s = 0; s < wbSectorCount; s += 1) {
    fat.writeUInt32LE(s + 1 < wbSectorCount ? s + 1 : ENDOFCHAIN, s * 4)
  }
  fat.writeUInt32LE(ENDOFCHAIN, dirSector * 4)
  for (let i = 0; i < fatSectorCount; i += 1) {
    fat.writeUInt32LE(FATSECT, (firstFatSector + i) * 4)
  }

  const output = Buffer.concat([header, paddedStream, dir, fat])
  if (output.length !== (1 + totalSectors) * SECTOR_SIZE) {
    throw new Error('OLE2 sector alignment mismatch')
  }
  return output
}

export function buildIcbcXlsBuffer(rows: readonly IcbcXlsRow[], defaultRemark = ''): Buffer {
  if (rows.length > 65000) {
    throw new Error('单份工行代发 .xls 最多支持 65000 条记录，请拆分生成')
  }

  const sst = new SharedStringTable()

  // XF index layout:
  //   0..14 : standard BIFF8 built-in style XFs (required by Excel)
  //   15    : default cell XF
  //   16    : header columns A-D (bold, ice_blue 0x1f, thin border, wrap, center)
  //   17    : header columns E-F (bold, rose 0x2d, thin border, wrap, center)
  //   18    : text cell (center, "@" format 49, thin border)
  //   19    : card cell (center, "@" format 49, thin border)
  //   20    : missing card cell (center, "@" format 49, yellow fill 0x0d, thin border)
  //   21    : amount cell (right, "0.00" format 2, thin border)
  //   22    : instruction note cell (left, top, wrap, no border)
  const XF_HDR_BLUE = 16
  const XF_HDR_PINK = 17
  const XF_TEXT = 18
  const XF_CARD = 19
  const XF_CARD_MISS = 20
  const XF_AMOUNT = 21
  const XF_NOTE = 22

  // Pre-populate SST for all strings used in the worksheet.
  const headerSst = ICBC_HEADERS.map(text => sst.add(text))
  const noteSst = sst.add(ICBC_INSTRUCTION_NOTE)
  const emptySst = sst.add('')
  const rowCells = rows.map(row => {
    const remark = (row.remark ?? defaultRemark).trim()
    return {
      nameSst: sst.add(row.name),
      cardSst: row.cardNo ? sst.add(row.cardNo) : null,
      amount: Math.round(row.amountCents) / 100,
      remarkSst: remark ? sst.add(remark) : emptySst,
    }
  })

  // Build Worksheet substream first so we know its exact byte size (and globals length determines its BOUNDSHEET offset).
  const wsParts: Buffer[] = []
  wsParts.push(buildBofRecord(0x0010))

  // DIMENSIONS: rows 0..max(67, rows.length), cols 0..7
  const dim = Buffer.alloc(14)
  dim.writeUInt32LE(0, 0)
  dim.writeUInt32LE(Math.max(68, rows.length + 1), 4)
  dim.writeUInt16LE(0, 8)
  dim.writeUInt16LE(7, 10)
  wsParts.push(biffRec(0x0200, dim))

  // Column widths matching official ICBC template
  const colWidths = [14, 24, 18, 16, 14, 14, 34]
  colWidths.forEach((w, colIdx) => {
    wsParts.push(buildColInfoRecord(colIdx, colIdx, w))
  })

  // Row records (header + data rows)
  wsParts.push(buildRowRecord(0, 0, 6, 640))
  for (let i = 0; i < rowCells.length; i += 1) {
    wsParts.push(buildRowRecord(i + 1, 0, i === 0 ? 7 : 6, 360))
  }
  if (rowCells.length === 0) {
    wsParts.push(buildRowRecord(1, 6, 7, 360))
  }

  // Row 0: headers
  for (let c = 0; c < headerSst.length; c += 1) {
    wsParts.push(buildLabelSst(0, c, c < 4 ? XF_HDR_BLUE : XF_HDR_PINK, headerSst[c]!))
  }

  // Data rows (1..N) — strictly contiguous with no blank rows in between.
  for (let i = 0; i < rowCells.length; i += 1) {
    const r = i + 1
    const cell = rowCells[i]!
    wsParts.push(buildLabelSst(r, 0, XF_TEXT, cell.nameSst))
    if (cell.cardSst !== null) {
      wsParts.push(buildLabelSst(r, 1, XF_CARD, cell.cardSst))
    } else {
      wsParts.push(buildBlankCell(r, 1, XF_CARD_MISS))
    }
    wsParts.push(buildNumberCell(r, 2, XF_AMOUNT, cell.amount))
    wsParts.push(buildLabelSst(r, 3, XF_TEXT, cell.remarkSst))
    wsParts.push(buildBlankCell(r, 4, XF_TEXT))
    wsParts.push(buildBlankCell(r, 5, XF_TEXT))
  }

  // G2:G68 instruction note merged area
  wsParts.push(buildLabelSst(1, 6, XF_NOTE, noteSst))
  wsParts.push(buildMergedCellsRecord([[1, 67, 6, 6]]))

  // WINDOW2: show gridlines, row/col headers, zero values, frozen panes, active/selected sheet.
  const win2 = Buffer.alloc(18)
  win2.writeUInt16LE(0x06b6 | 0x0008 | 0x0100, 0)
  win2.writeUInt16LE(0, 2) // rwTop
  win2.writeUInt16LE(0, 4) // colLeft
  win2.writeUInt32LE(0x00000040, 6) // icvHdr
  wsParts.push(biffRec(0x023e, win2))

  // PANE: freeze top row (row 1)
  const pane = Buffer.alloc(10)
  pane.writeUInt16LE(0, 0) // x (cols frozen)
  pane.writeUInt16LE(1, 2) // y (rows frozen)
  pane.writeUInt16LE(1, 4) // rwTop
  pane.writeUInt16LE(0, 6) // colLeft
  pane.writeUInt16LE(2, 8) // pnnAct = lower-left pane
  wsParts.push(biffRec(0x0041, pane))

  wsParts.push(buildEofRecord())
  const wsStream = Buffer.concat(wsParts)

  // Build Workbook Globals substream
  const globalPrefix: Buffer[] = []
  globalPrefix.push(buildBofRecord(0x0005))

  // CODEPAGE = 1200 (UTF-16LE)
  const cp = Buffer.alloc(2)
  cp.writeUInt16LE(0x04b0, 0)
  globalPrefix.push(biffRec(0x0042, cp))

  // WINDOW1
  const win1 = Buffer.alloc(18)
  win1.writeUInt16LE(0, 0)
  win1.writeUInt16LE(0, 2)
  win1.writeUInt16LE(16000, 4)
  win1.writeUInt16LE(10000, 6)
  win1.writeUInt16LE(0x0038, 8) // grbit: hscroll + vscroll + tabs
  win1.writeUInt16LE(0, 10) // itabCur
  win1.writeUInt16LE(0, 12) // itabFirst
  win1.writeUInt16LE(1, 14) // ctabSel
  win1.writeUInt16LE(600, 16) // wTabRatio
  globalPrefix.push(biffRec(0x003d, win1))

  // FONT records: indices 0, 1, 2, 3 (note: BIFF8 skips font index 4, so next is index 5 = bold).
  globalPrefix.push(buildFontRecord('宋体', 200, false)) // font 0
  globalPrefix.push(buildFontRecord('宋体', 200, false)) // font 1
  globalPrefix.push(buildFontRecord('宋体', 200, false)) // font 2
  globalPrefix.push(buildFontRecord('宋体', 200, false)) // font 3
  globalPrefix.push(buildFontRecord('宋体', 200, true))  // font 5 (bold)

  // FORMAT records: built-in 2 = "0.00", built-in 49 = "@"; explicitly register 164 = "0.00" as well for clarity.
  globalPrefix.push(buildFormatRecord(164, '0.00'))

  // XF records: 0..14 style XFs + 15 default cell XF + 16..22 custom cell XFs
  for (let i = 0; i < 15; i += 1) {
    globalPrefix.push(buildXfRecord({ isStyle: true, fontIdx: 0, fmtIdx: 0 }))
  }
  globalPrefix.push(buildXfRecord({ isStyle: false, fontIdx: 0, fmtIdx: 0 })) // 15 default cell
  globalPrefix.push(buildXfRecord({ fontIdx: 5, fmtIdx: 49, hAlign: 2, vAlign: 1, wrap: true, thinBorder: true, bgColorIdx: 0x1f })) // 16 hdr blue
  globalPrefix.push(buildXfRecord({ fontIdx: 5, fmtIdx: 49, hAlign: 2, vAlign: 1, wrap: true, thinBorder: true, bgColorIdx: 0x2d })) // 17 hdr pink
  globalPrefix.push(buildXfRecord({ fontIdx: 0, fmtIdx: 49, hAlign: 2, vAlign: 1, thinBorder: true })) // 18 text
  globalPrefix.push(buildXfRecord({ fontIdx: 0, fmtIdx: 49, hAlign: 2, vAlign: 1, thinBorder: true })) // 19 card
  globalPrefix.push(buildXfRecord({ fontIdx: 0, fmtIdx: 49, hAlign: 2, vAlign: 1, thinBorder: true, bgColorIdx: 0x0d })) // 20 missing card (yellow)
  globalPrefix.push(buildXfRecord({ fontIdx: 0, fmtIdx: 164, hAlign: 3, vAlign: 1, thinBorder: true })) // 21 amount 0.00
  globalPrefix.push(buildXfRecord({ fontIdx: 0, fmtIdx: 49, hAlign: 1, vAlign: 0, wrap: true, thinBorder: false })) // 22 note

  // BOUNDSHEET placeholder (exact offset filled once total globals size is computed)
  const sheetNameBuf = encodeBiffUnicode8(ICBC_SHEET_NAME)
  const boundsheetLen = 4 + 6 + sheetNameBuf.length

  const globalSuffix: Buffer[] = [
    ...sst.buildRecords(),
    buildEofRecord(),
  ]

  const prefixBuf = Buffer.concat(globalPrefix)
  const suffixBuf = Buffer.concat(globalSuffix)
  const wsOffset = prefixBuf.length + boundsheetLen + suffixBuf.length

  const bsPayload = Buffer.allocUnsafe(6 + sheetNameBuf.length)
  bsPayload.writeUInt32LE(wsOffset, 0)
  bsPayload.writeUInt8(0x00, 4) // visible
  bsPayload.writeUInt8(0x00, 5) // worksheet
  sheetNameBuf.copy(bsPayload, 6)
  const boundsheetRec = biffRec(0x0085, bsPayload)

  const workbookStream = Buffer.concat([prefixBuf, boundsheetRec, suffixBuf, wsStream])
  return wrapOle2Workbook(workbookStream)
}
