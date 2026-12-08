import { createSystemClient } from '@/lib/supabase/system'
import { supabaseReady } from '@/lib/data/memory-store'
import { logEvent } from '@/lib/logging'
import {
  createTicket,
  updateStatus,
  type TicketRecord,
} from '@/modules/tickets/service'
import {
  loadAriWorkbookBytes,
  resolveAriSheetSource,
} from './fetch-source'
import { parseAriWorkbook, type AriSheetRow } from './parse-workbook'

export type AriSheetSyncResult = {
  ok: boolean
  dryRun: boolean
  skipped?: boolean
  reason?: string
  source?: string
  openRows: number
  closedRows: number
  created: number
  updatedClosed: number
  unchanged: number
  missingStore: number
  errors: string[]
}

function dryRunEnabled(): boolean {
  return process.env.ARI_SHEET_SYNC_DRY_RUN?.trim() === '1'
}

function normDesc(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 100)
}

async function findByExternalRef(
  externalRef: string,
): Promise<TicketRecord | null> {
  if (!(await supabaseReady())) return null
  const supabase = createSystemClient('ari_sheet_sync')
  const { data, error } = await supabase
    .from('tickets')
    .select('*')
    .eq('external_ref', externalRef)
    .maybeSingle()
  if (error || !data) return null
  return data as TicketRecord
}

/** Legacy Ari imports had no external_ref — match by store + description. */
async function findLegacyAriMatch(
  row: AriSheetRow,
): Promise<TicketRecord | null> {
  if (!(await supabaseReady()) || !row.storeCode) return null
  const supabase = createSystemClient('ari_sheet_sync')
  const { data: store } = await supabase
    .from('stores')
    .select('id')
    .eq('code', row.storeCode)
    .maybeSingle()
  if (!store?.id) return null
  const needle = normDesc(row.request)
  if (needle.length < 12) return null
  const { data: rows } = await supabase
    .from('tickets')
    .select('*')
    .eq('store_id', store.id)
    .is('external_ref', null)
    .order('created_at', { ascending: true })
    .limit(80)
  const hit = (rows ?? []).find((t) => {
    const desc = normDesc(String((t as { description?: string }).description ?? ''))
    return desc === needle || desc.startsWith(needle) || needle.startsWith(desc)
  })
  return (hit as TicketRecord) ?? null
}

async function linkExternalRef(
  ticketId: string,
  externalRef: string,
): Promise<void> {
  const supabase = createSystemClient('ari_sheet_sync')
  await supabase
    .from('tickets')
    .update({
      external_ref: externalRef,
      updated_at: new Date().toISOString(),
    })
    .eq('id', ticketId)
}

async function findExistingForRow(
  row: AriSheetRow,
): Promise<TicketRecord | null> {
  const byRef = await findByExternalRef(row.externalKey)
  if (byRef) return byRef
  const legacy = await findLegacyAriMatch(row)
  if (legacy) {
    await linkExternalRef(legacy.id, row.externalKey)
    return { ...legacy, external_ref: row.externalKey }
  }
  return null
}

function ticketInputFromRow(row: AriSheetRow) {
  return {
    storeCode: row.storeCode!,
    description: row.notes
      ? `${row.request}\n\nהערות: ${row.notes}`
      : row.request,
    title: row.request.slice(0, 120),
    category: row.category,
    priority: row.priority,
    urgent: row.urgent,
    source: 'web_fallback' as const,
    reporterName: row.manager || undefined,
    language: 'he',
    externalRef: row.externalKey,
    skipNotify: true,
    aiSummary: `ייבוא מגיליון ארי · ${row.sheet}`,
    aiRaw: {
      import: 'ari-sheet-sync',
      sheet: row.sheet,
      row: row.row,
      storeCode: row.storeCode,
      reported: row.reported,
      external_key: row.externalKey,
      closed_in_sheet: row.closed,
    },
  }
}

async function upsertOpenRow(
  row: AriSheetRow,
  dryRun: boolean,
): Promise<'created' | 'unchanged' | 'missing_store' | 'error'> {
  if (!row.storeCode) return 'missing_store'
  const existing = await findExistingForRow(row)
  if (existing) return 'unchanged'
  if (dryRun) return 'created'
  try {
    await createTicket(ticketInputFromRow(row))
    return 'created'
  } catch (err) {
    logEvent(
      'ari-sheet-sync',
      'error',
      err instanceof Error ? err.message : 'create failed',
      { externalKey: row.externalKey },
    )
    return 'error'
  }
}

async function upsertClosedRow(
  row: AriSheetRow,
  dryRun: boolean,
): Promise<'created' | 'updatedClosed' | 'unchanged' | 'missing_store' | 'error'> {
  if (!row.storeCode) return 'missing_store'
  let existing = await findExistingForRow(row)
  let justCreated = false
  if (!existing) {
    if (dryRun) return 'created'
    try {
      existing = await createTicket(ticketInputFromRow(row))
      justCreated = true
    } catch (err) {
      logEvent(
        'ari-sheet-sync',
        'error',
        err instanceof Error ? err.message : 'create closed failed',
        { externalKey: row.externalKey },
      )
      return 'error'
    }
  }
  if (['resolved', 'closed', 'cancelled'].includes(existing.status)) {
    return justCreated ? 'created' : 'unchanged'
  }
  if (dryRun) return 'updatedClosed'
  try {
    await updateStatus(existing.id, 'resolved', null, {
      ariManualClose: true,
      actorRoles: ['global_maintenance'],
      overrideReason: 'נסגר לפי גיליון ארי (סנכרון)',
    })
    return justCreated ? 'created' : 'updatedClosed'
  } catch (err) {
    logEvent(
      'ari-sheet-sync',
      'error',
      err instanceof Error ? err.message : 'close failed',
      { ticketId: existing.id },
    )
    return 'error'
  }
}

/** One-way Ari workbook → MILO. Sheet is source of truth. */
export async function syncAriSheet(): Promise<AriSheetSyncResult> {
  const dryRun = dryRunEnabled()
  const source = resolveAriSheetSource()
  if (source.kind === 'missing') {
    return {
      ok: true,
      dryRun,
      skipped: true,
      reason: source.reason,
      openRows: 0,
      closedRows: 0,
      created: 0,
      updatedClosed: 0,
      unchanged: 0,
      missingStore: 0,
      errors: [],
    }
  }

  let bytes: Buffer
  try {
    bytes = await loadAriWorkbookBytes(source)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'source fetch failed'
    logEvent('ari-sheet-sync', 'error', message, { source })
    return {
      ok: false,
      dryRun,
      skipped: true,
      reason: message,
      source:
        source.kind === 'local'
          ? `local:${source.path}`
          : source.kind === 'drive'
            ? `drive:${source.fileId}`
            : 'url',
      openRows: 0,
      closedRows: 0,
      created: 0,
      updatedClosed: 0,
      unchanged: 0,
      missingStore: 0,
      errors: [message],
    }
  }
  const parsed = await parseAriWorkbook(bytes)
  const errors: string[] = []
  let created = 0
  let updatedClosed = 0
  let unchanged = 0
  let missingStore = 0

  for (const row of parsed.open) {
    const result = await upsertOpenRow(row, dryRun)
    if (result === 'created') created++
    else if (result === 'unchanged') unchanged++
    else if (result === 'missing_store') missingStore++
    else errors.push(`create:${row.externalKey}`)
  }

  for (const row of parsed.closed) {
    const result = await upsertClosedRow(row, dryRun)
    if (result === 'created') {
      created++
      updatedClosed++
    } else if (result === 'updatedClosed') updatedClosed++
    else if (result === 'unchanged') unchanged++
    else if (result === 'missing_store') missingStore++
    else errors.push(`close:${row.externalKey}`)
  }

  const result: AriSheetSyncResult = {
    ok: errors.length === 0,
    dryRun,
    source:
      source.kind === 'local'
        ? `local:${source.path}`
        : source.kind === 'drive'
          ? `drive:${source.fileId}`
          : `url`,
    openRows: parsed.open.length,
    closedRows: parsed.closed.length,
    created,
    updatedClosed,
    unchanged,
    missingStore,
    errors: errors.slice(0, 20),
  }
  logEvent('ari-sheet-sync', 'info', 'synced', result)
  return result
}
