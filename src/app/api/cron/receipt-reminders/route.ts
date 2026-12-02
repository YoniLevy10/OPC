import { NextResponse } from 'next/server'
import { logEvent } from '@/lib/logging'
import { captureError } from '@/lib/monitoring'
import {
  memGet,
  memListTickets,
  supabaseReady,
} from '@/lib/data/memory-store'
import { createSystemClient } from '@/lib/supabase/system'
import { appendEvent } from '@/modules/tickets/service'
import { lockedEngagementFor } from '@/modules/engagements/service'
import { notifyProfessionalReceiptReminder } from '@/modules/pro/notify-sms'

export const runtime = 'nodejs'

/**
 * Soft receipt SMS ladder after store confirm / close — days 1 → 2 → 3.
 * Copy tells the pro to ignore if they already emailed Ari.
 * No tracking of whether a receipt was actually received.
 */

const MAX_RECEIPT_REMINDERS = 3

function cronAuthorized(request: Request): boolean {
  if (process.env.MAINTAINOS_FORCE_MEMORY === '1') return true
  const secret = process.env.CRON_SECRET?.trim()
  if (!secret) return false
  const auth = request.headers.get('authorization')
  if (auth === `Bearer ${secret}`) return true
  if (request.headers.get('x-cron-secret') === secret) return true
  if (request.headers.get('cron-secret') === secret) return true
  return false
}

type Candidate = {
  id: string
  status: string
  store_confirmed_at: string | null
  closed_at: string | null
  receipt_reminder_level: number
}

function closedSinceMs(c: Candidate): number {
  const raw = c.store_confirmed_at || c.closed_at
  if (!raw) return 0
  const ms = new Date(raw).getTime()
  return Number.isFinite(ms) ? ms : 0
}

async function loadClosedAwaitingReceipt(): Promise<Candidate[]> {
  if (await supabaseReady()) {
    const supabase = createSystemClient('receipt_reminders_cron')
    let { data, error } = await supabase
      .from('tickets')
      .select(
        'id, status, store_confirmed_at, closed_at, receipt_reminder_level',
      )
      .eq('status', 'closed')
      .not('store_confirmed_at', 'is', null)
      .lt('receipt_reminder_level', MAX_RECEIPT_REMINDERS)
      .limit(200)
    if (error && error.message.includes('receipt_reminder_level')) {
      const fallback = await supabase
        .from('tickets')
        .select('id, status, store_confirmed_at, closed_at')
        .eq('status', 'closed')
        .not('store_confirmed_at', 'is', null)
        .limit(200)
      data = (fallback.data ?? []).map((row) => ({
        ...row,
        receipt_reminder_level: 0,
      })) as typeof data
      error = fallback.error
    }
    if (error) throw new Error(error.message)
    return (data ?? []).map((r) => {
      const row = r as Record<string, unknown>
      return {
        id: String(row.id),
        status: String(row.status),
        store_confirmed_at: (row.store_confirmed_at as string | null) ?? null,
        closed_at: (row.closed_at as string | null) ?? null,
        receipt_reminder_level: Number(row.receipt_reminder_level ?? 0),
      }
    })
  }

  return memListTickets()
    .filter(
      (t) =>
        t.status === 'closed' &&
        Boolean(t.store_confirmed_at) &&
        (t.receipt_reminder_level ?? 0) < MAX_RECEIPT_REMINDERS,
    )
    .map((t) => ({
      id: t.id,
      status: t.status,
      store_confirmed_at: t.store_confirmed_at,
      closed_at: t.closed_at,
      receipt_reminder_level: t.receipt_reminder_level ?? 0,
    }))
}

async function setReceiptReminderLevel(
  ticketId: string,
  level: number,
): Promise<void> {
  if (await supabaseReady()) {
    const supabase = createSystemClient('receipt_reminders_cron')
    const { error } = await supabase
      .from('tickets')
      .update({
        receipt_reminder_level: level,
        updated_at: new Date().toISOString(),
      })
      .eq('id', ticketId)
    if (error && error.message.includes('receipt_reminder_level')) {
      return
    }
    return
  }
  const ticket = memGet(ticketId)
  if (!ticket) return
  ticket.receipt_reminder_level = level
  ticket.updated_at = new Date().toISOString()
}

export async function GET(request: Request) {
  if (!cronAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const now = Date.now()
  let nudged = 0
  let skipped = 0
  const levels: number[] = []

  try {
    const candidates = await loadClosedAwaitingReceipt()
    for (const c of candidates) {
      const started = closedSinceMs(c)
      if (!started) {
        skipped += 1
        continue
      }

      const elapsedDays = (now - started) / 86_400_000
      const current = c.receipt_reminder_level || 0
      let nextDay = 0
      for (let day = 1; day <= MAX_RECEIPT_REMINDERS; day += 1) {
        if (elapsedDays >= day && current < day) {
          nextDay = day
          break
        }
      }
      if (!nextDay) {
        skipped += 1
        continue
      }

      const engagement = await lockedEngagementFor(c.id).catch(() => null)
      if (!engagement?.professionalPhone?.trim()) {
        // No locked pro — stop the ladder so we don't re-scan forever.
        await setReceiptReminderLevel(c.id, MAX_RECEIPT_REMINDERS)
        skipped += 1
        continue
      }

      const notice = await notifyProfessionalReceiptReminder(c.id, nextDay)
      await setReceiptReminderLevel(c.id, nextDay)
      await appendEvent(c.id, 'receipt_reminder', null, {
        day: nextDay,
        max: MAX_RECEIPT_REMINDERS,
        smsOk: notice?.ok ?? false,
        line: notice?.line ?? null,
      })
      levels.push(nextDay)
      nudged += 1
    }

    logEvent('cron:receipt_reminders', 'info', 'done', {
      nudged,
      skipped,
      levels,
    })
    return NextResponse.json({
      ok: true,
      nudged,
      skipped,
      levels,
      maxReminders: MAX_RECEIPT_REMINDERS,
    })
  } catch (err) {
    captureError(err, { route: 'GET /api/cron/receipt-reminders' })
    logEvent('cron:receipt_reminders', 'error', 'failed', {
      error: err instanceof Error ? err.message : String(err),
    })
    return NextResponse.json({ error: 'failed' }, { status: 500 })
  }
}
