import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ariExternalKey, parseAriWorkbook } from './parse-workbook'

describe('ariExternalKey', () => {
  it('is stable for the same request text', () => {
    const a = ariExternalKey({
      storeCode: '6036',
      sheet: 'אריאל',
      reported: '2026-10-01',
      request: 'מזגן לא מקרר',
    })
    const b = ariExternalKey({
      storeCode: '6036',
      sheet: 'אריאל',
      reported: '2026-10-01',
      request: 'מזגן  לא   מקרר',
    })
    expect(a).toBe(b)
    expect(a.startsWith('ari:6036:2026-10-01:')).toBe(true)
  })
})

describe('parseAriWorkbook', () => {
  it('parses the Ari maintenance workbook snapshot', async () => {
    const file = path.join(
      process.cwd(),
      '.local/ari-import/maintenance.xlsx',
    )
    let buffer: Buffer
    try {
      buffer = await readFile(file)
    } catch {
      // Snapshot not checked into CI clones without .local
      return
    }
    const parsed = await parseAriWorkbook(buffer)
    expect(parsed.open.length).toBeGreaterThan(50)
    expect(parsed.open.every((row) => row.externalKey.startsWith('ari:'))).toBe(
      true,
    )
    expect(parsed.open.some((row) => row.storeCode === '6036')).toBe(true)
  })
})
