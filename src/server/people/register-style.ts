import type ExcelJS from 'exceljs'

// D-52: printable layout for the registers exported to the bureau (考核结果登记表, 在编教职工基本信息登记表): a bold
// centred title, a bordered and shaded header that wraps, borders on every data cell, the header kept in view while
// scrolling, and A4 landscape printing fitted to one page wide with the header repeated on each page.
export function styleRegisterSheet(sheet: ExcelJS.Worksheet, options: { columns: number; headerRow: number; lastRow: number; widths?: readonly number[] }) {
  const thin = { style: 'thin' as const, color: { argb: 'FF000000' } }
  const border = { top: thin, left: thin, bottom: thin, right: thin }
  const title = sheet.getCell(1, 1)
  title.font = { bold: true, size: 16 }
  title.alignment = { horizontal: 'center', vertical: 'middle' }
  sheet.getRow(1).height = 30
  for (let column = 1; column <= options.columns; column += 1) {
    const cell = sheet.getCell(options.headerRow, column)
    cell.font = { bold: true }
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFEFEF' } }
    cell.border = border
    sheet.getColumn(column).width = options.widths?.[column - 1] ?? 12
    for (let row = options.headerRow + 1; row <= options.lastRow; row += 1) {
      const data = sheet.getCell(row, column)
      data.border = border
      data.alignment = { vertical: 'middle', wrapText: true }
    }
  }
  sheet.getRow(options.headerRow).height = 36
  sheet.views = [{ state: 'frozen', ySplit: options.headerRow }]
  sheet.pageSetup = { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0,
    printTitlesRow: `${options.headerRow}:${options.headerRow}`, horizontalCentered: true,
    margins: { left: 0.4, right: 0.4, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 } }
}

// Chinese date for the form's 填报日期 line, e.g. 2026 年 11 月 17 日.
// Always formatted in China Standard Time (UTC+8, no DST) regardless of the host OS timezone.
const chinaOffsetMs = 8 * 60 * 60 * 1000
export function chineseDate(time: number) {
  const date = new Date(time + chinaOffsetMs)
  return `${date.getUTCFullYear()} 年 ${date.getUTCMonth() + 1} 月 ${date.getUTCDate()} 日`
}
