import { readFile } from 'node:fs/promises'
import { downloadDriveBytes } from '@/modules/drive/download'

export type AriSheetSource =
  | { kind: 'local'; path: string }
  | { kind: 'drive'; fileId: string }
  | { kind: 'url'; url: string }
  | { kind: 'missing'; reason: string }

/** Resolve where Ari's workbook currently lives. */
export function resolveAriSheetSource(): AriSheetSource {
  const local = process.env.ARI_FAULTS_LOCAL_PATH?.trim()
  if (local) return { kind: 'local', path: local }

  const fileId =
    process.env.ARI_FAULTS_DRIVE_FILE_ID?.trim() ||
    process.env.ARI_FAULTS_SPREADSHEET_ID?.trim()
  if (fileId) return { kind: 'drive', fileId }

  const url = process.env.ARI_FAULTS_XLSX_URL?.trim()
  if (url) return { kind: 'url', url }

  return {
    kind: 'missing',
    reason:
      'Set ARI_FAULTS_DRIVE_FILE_ID (or ARI_FAULTS_SPREADSHEET_ID / ARI_FAULTS_XLSX_URL / ARI_FAULTS_LOCAL_PATH)',
  }
}

export async function loadAriWorkbookBytes(
  source: Exclude<AriSheetSource, { kind: 'missing' }>,
): Promise<Buffer> {
  if (source.kind === 'local') {
    return readFile(source.path)
  }
  if (source.kind === 'url') {
    const res = await fetch(source.url, { redirect: 'follow' })
    if (!res.ok) {
      throw new Error(`xlsx url fetch failed: ${res.status}`)
    }
    return Buffer.from(await res.arrayBuffer())
  }
  return downloadDriveBytes(source.fileId)
}
