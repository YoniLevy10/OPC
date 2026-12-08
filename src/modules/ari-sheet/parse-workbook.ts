import ExcelJS from 'exceljs'
import { createHash } from 'node:crypto'
import {
  ARI_SHEET_SKIP_TABS,
  ARI_SHEET_STORE_CODES,
} from './store-codes'

const GREEN = new Set([
  'FF00FF00',
  'FF6AA84F',
  'FF93C47D',
  'FFB6D7A8',
  'FF188038',
])
const SKIP = /נא עדכנו|לסמן בירוק|חזרה לדף הבית|תודה וכל הכבוד|^מנהל חנות$/

export type AriSheetRow = {
  externalKey: string
  sheet: string
  storeCode: string | null
  row: number
  manager: string
  reported: string | null
  request: string
  notes: string
  end: string
  closed: boolean
  category: string
  priority: 'critical' | 'high' | 'medium' | 'low'
  urgent: boolean
}

function cellText(value: unknown): string {
  if (value == null) return ''
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  if (typeof value === 'object') {
    const obj = value as {
      richText?: { text?: string }[]
      text?: string
      result?: unknown
    }
    if (Array.isArray(obj.richText)) {
      return obj.richText.map((part) => part.text ?? '').join('')
    }
    if (obj.text) return String(obj.text)
    if (obj.result != null) return String(obj.result)
  }
  return String(value).replace(/\s+/g, ' ').trim()
}

function isRed(cell: ExcelJS.Cell): boolean {
  const fill = cell.fill as { fgColor?: { argb?: string } } | undefined
  return fill?.fgColor?.argb === 'FFFF0000'
}

function isGreen(cell: ExcelJS.Cell): boolean {
  const fill = cell.fill as { fgColor?: { argb?: string } } | undefined
  return GREEN.has(fill?.fgColor?.argb || '')
}

function closed(status: string, notes: string, end: string): boolean {
  const blob = `${status} ${notes} ${end}`
  if (/לא\s*טופל|עדיין|לבן/.test(blob)) return false
  return /טופל/.test(`${status} ${end}`)
}

function classify(text: string): [string, AriSheetRow['priority']] {
  const t = text.trim()
  if (/עשן|שריפה|ריח\s*שרוף|ניצוצ/.test(t)) return ['electrical', 'critical']
  if (/מזגן|מיזוג/.test(t)) return ['hvac', 'high']
  if (/חשמל|קצר|תאורה|נורה|מנור|ספוט|לד|שלט/.test(t))
    return ['electrical', 'high']
  if (/מים|נזיל|ביוב|ברז|שירותים|כיור|אסלה|טמי|תמי 4/.test(t))
    return ['plumbing', 'high']
  if (/דלת|מנעול|כספת|אזעקה/.test(t)) return ['security', 'critical']
  if (/מחשב|קופה|מסך|טלוויז|אינטרנט|מדפסת|מוזיקה/.test(t))
    return ['it', 'medium']
  if (/ניקיון|ריח|יונים/.test(t)) return ['cleaning', 'medium']
  return ['other', 'medium']
}

/** Stable key so row inserts in the sheet do not duplicate tickets. */
export function ariExternalKey(input: {
  storeCode: string | null
  sheet: string
  reported: string | null
  request: string
}): string {
  const norm = input.request.replace(/\s+/g, ' ').trim().toLowerCase()
  const digest = createHash('sha1').update(norm).digest('hex').slice(0, 12)
  const store = input.storeCode || input.sheet
  const when = input.reported || 'na'
  return `ari:${store}:${when}:${digest}`
}

/**
 * Parse Ari's multi-tab maintenance workbook (Excel).
 * Only rows below the red horizontal marker (or from Oct 2025 fallback) count.
 */
export async function parseAriWorkbook(
  buffer: ArrayBuffer | Buffer | Uint8Array,
): Promise<{ open: AriSheetRow[]; closed: AriSheetRow[]; noLine: string[] }> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer as ExcelJS.Buffer)

  const open: AriSheetRow[] = []
  const closedRows: AriSheetRow[] = []
  const noLine: string[] = []

  for (const sheet of wb.worksheets) {
    if (ARI_SHEET_SKIP_TABS.has(sheet.name)) continue
    const code = ARI_SHEET_STORE_CODES[sheet.name] ?? null
    let line = 0
    for (let i = 2; i <= sheet.rowCount; i++) {
      const row = sheet.getRow(i)
      let red = 0
      for (let c = 1; c <= 7; c++) {
        if (isRed(row.getCell(c))) red++
      }
      const requestCell = cellText(row.getCell(3).value)
      if (red >= 1 && !requestCell) line = i
    }
    let start = line ? line + 1 : 0
    if (!line) {
      noLine.push(sheet.name)
      for (let i = 3; i <= sheet.rowCount; i++) {
        const reported = cellText(sheet.getRow(i).getCell(2).value)
        if (/^20\d{2}-\d{2}-\d{2}$/.test(reported) && reported >= '2025-10-01') {
          start = i
          break
        }
      }
      if (!start) continue
    }

    let manager = ''
    for (let i = start; i <= sheet.rowCount; i++) {
      const row = sheet.getRow(i)
      const cols: string[] = []
      let green = false
      for (let c = 1; c <= 7; c++) {
        const cell = row.getCell(c)
        cols[c] = cellText(cell.value)
        if (isGreen(cell)) green = true
      }
      const request = cols[3] || ''
      if (request.length < 4 || SKIP.test(request)) continue
      if (cols[1]) manager = cols[1]
      const notes = cols[6] || ''
      const end = cols[7] || ''
      const urgent = /דחוף/.test(`${cols[4] || ''} ${cols[5] || ''}`)
      const classified = classify(request)
      const category = classified[0]
      let priority = classified[1]
      if (urgent && (priority === 'medium' || priority === 'low')) {
        priority = 'high'
      }
      const reported = cols[2] || null
      const isClosed = green || closed(cols[5] || '', notes, end)
      const item: AriSheetRow = {
        externalKey: ariExternalKey({
          storeCode: code,
          sheet: sheet.name,
          reported,
          request,
        }),
        sheet: sheet.name,
        storeCode: code,
        row: i,
        manager,
        reported,
        request,
        notes,
        end,
        closed: isClosed,
        category,
        priority,
        urgent,
      }
      if (isClosed) closedRows.push(item)
      else open.push(item)
    }
  }

  return { open, closed: closedRows, noLine }
}
