import 'server-only'

import {
  MEM_COUNTRY_ID,
  memAddInboxMessage,
  memGetSession,
  memListSessions,
  memUpsertSession,
  supabaseReady,
} from '@/lib/data/memory-store'
import { createSystemClient } from '@/lib/supabase/system'
import { logEvent } from '@/lib/logging'
import { normalizePhoneDigits } from '@/lib/phone'
import { phonesMatch } from '@/modules/whatsapp/classify'
import { humanPauseUntilIso } from '@/modules/whatsapp/human-pause'
import {
  sendWhatsAppMedia,
  sendWhatsAppTemplate,
  sendWhatsAppText,
  type OutboundMediaKind,
} from '@/modules/whatsapp/send'
import {
  defaultProShareTemplateLang,
  defaultProShareTemplateName,
} from '@/modules/whatsapp/templates'
import { isCareWindowOpen } from '@/modules/inbox/service'

export type PendingShareMedia = {
  kind: OutboundMediaKind
  url: string
  caption?: string | null
}

export type PendingSharePack = {
  ticketId: string
  summary: string
  media: PendingShareMedia[]
  heldAt: string
}

const PENDING_SHARE_KEY = 'pending_share'

/** Keep the held pack long enough for the pro to tap «אשר קבלה» (Meta window is 24h). */
const PRO_SHARE_HOLD_TTL_MS = 7 * 24 * 60 * 60 * 1000

export function proShareHoldExpiresAt(fromMs = Date.now()): string {
  return new Date(fromMs + PRO_SHARE_HOLD_TTL_MS).toISOString()
}

/** True when draft still holds a pack waiting for «אשר קבלה». */
export function draftHasPendingShare(
  draft: Record<string, unknown> | null | undefined,
): boolean {
  return parsePendingShare(draft) !== null
}

export function parsePendingShare(
  draft: Record<string, unknown> | null | undefined,
): PendingSharePack | null {
  const raw = draft?.[PENDING_SHARE_KEY]
  if (!raw || typeof raw !== 'object') return null
  const pack = raw as Record<string, unknown>
  const ticketId = typeof pack.ticketId === 'string' ? pack.ticketId.trim() : ''
  const summary = typeof pack.summary === 'string' ? pack.summary.trim() : ''
  if (!ticketId || !summary) return null
  const media: PendingShareMedia[] = Array.isArray(pack.media)
    ? pack.media.flatMap((item) => {
        if (!item || typeof item !== 'object') return []
        const row = item as Record<string, unknown>
        const kind = row.kind
        const url = typeof row.url === 'string' ? row.url.trim() : ''
        if (
          (kind !== 'image' && kind !== 'video' && kind !== 'document') ||
          !url
        ) {
          return []
        }
        return [
          {
            kind,
            url,
            caption: typeof row.caption === 'string' ? row.caption : null,
          } satisfies PendingShareMedia,
        ]
      })
    : []
  return {
    ticketId,
    summary,
    media,
    heldAt:
      typeof pack.heldAt === 'string' && pack.heldAt
        ? pack.heldAt
        : new Date().toISOString(),
  }
}

export function mergePendingShare(
  draft: Record<string, unknown> | null | undefined,
  pack: PendingSharePack,
): Record<string, unknown> {
  return {
    ...(draft ?? {}),
    [PENDING_SHARE_KEY]: {
      ticketId: pack.ticketId,
      summary: pack.summary,
      media: pack.media,
      heldAt: pack.heldAt || new Date().toISOString(),
    },
  }
}

export function clearPendingShare(
  draft: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const next = { ...(draft ?? {}) }
  delete next[PENDING_SHARE_KEY]
  return next
}

async function loadLastInboundAt(waId: string): Promise<string | null> {
  if (!(await supabaseReady())) {
    const session = memListSessions().find((s) => phonesMatch(s.wa_id, waId))
    const live = session ? memGetSession(session.wa_id) : null
    // last_inbound is often message text — not a timestamp. Prefer null → closed.
    return null
  }
  const supabase = createSystemClient('pro_share_window')
  const { data: lastIn } = await supabase
    .from('inbox_messages')
    .select('created_at')
    .eq('wa_id', waId)
    .eq('direction', 'inbound')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (lastIn?.created_at) return String(lastIn.created_at)

  const { data: waIn } = await supabase
    .from('whatsapp_messages')
    .select('created_at')
    .eq('wa_id', waId)
    .eq('direction', 'inbound')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  return waIn?.created_at ? String(waIn.created_at) : null
}

export async function careWindowOpenForWaId(waId: string): Promise<boolean> {
  const last = await loadLastInboundAt(waId)
  return isCareWindowOpen(last)
}

/**
 * Ensure a pro_coord session exists (memory + Supabase) and hold the share pack.
 */
export async function holdProSharePack(input: {
  waId: string
  countryId?: string | null
  storeId?: string | null
  storeCode?: string | null
  displayName?: string | null
  linkedProfessionalId?: string | null
  pack: PendingSharePack
}): Promise<void> {
  const waId = normalizePhoneDigits(input.waId) || input.waId
  const pauseUntil = humanPauseUntilIso()
  const holdExpiresAt = proShareHoldExpiresAt()
  const existing = memListSessions().find((s) => phonesMatch(s.wa_id, waId))
  const base = existing ? memGetSession(existing.wa_id) : null
  const draft = mergePendingShare(base?.draft_payload ?? null, input.pack)
  const linkedProfessionalId =
    input.linkedProfessionalId ?? base?.linked_professional_id ?? null

  memUpsertSession({
    wa_id: waId,
    country_id: input.countryId || base?.country_id || MEM_COUNTRY_ID,
    store_id: input.storeId ?? base?.store_id ?? null,
    store_code: input.storeCode ?? base?.store_code ?? null,
    customer_name: input.displayName ?? base?.customer_name ?? null,
    state: 'done',
    // Keep active_ticket_id so intake getOrCreateSession does not wipe draft_payload.
    active_ticket_id: input.pack.ticketId,
    pending_description: null,
    human_takeover: true,
    human_takeover_until: pauseUntil,
    thread_kind: 'pro_coord',
    bot_mode: 'never',
    linked_professional_id: linkedProfessionalId,
    linked_ticket_id: input.pack.ticketId,
    draft_payload: draft,
    last_inbound: base?.last_inbound ?? null,
    // Must outlive the Meta 24h window — otherwise getOrCreateSession wipes pending_share.
    expires_at: holdExpiresAt,
  })

  if (!(await supabaseReady())) return

  const supabase = createSystemClient('pro_share_hold')
  const { data: row } = await supabase
    .from('intake_sessions')
    .select('id, draft_payload, country_id, organization_id')
    .eq('wa_id', waId)
    .maybeSingle()

  const patch: Record<string, unknown> = {
    draft_payload: mergePendingShare(
      (row?.draft_payload as Record<string, unknown> | null) ?? null,
      input.pack,
    ),
    human_takeover: true,
    human_takeover_until: pauseUntil,
    thread_kind: 'pro_coord',
    bot_mode: 'never',
    linked_professional_id: linkedProfessionalId,
    linked_ticket_id: input.pack.ticketId,
    active_ticket_id: input.pack.ticketId,
    store_id: input.storeId ?? null,
    store_code: input.storeCode ?? null,
    customer_name: input.displayName ?? null,
    state: 'done',
    expires_at: holdExpiresAt,
    updated_at: new Date().toISOString(),
  }

  if (row?.id) {
    const { error } = await supabase
      .from('intake_sessions')
      .update(patch)
      .eq('id', row.id)
    if (error) {
      logEvent('pro_share', 'warn', 'hold_update_failed', {
        waId,
        error: error.message,
      })
    }
    return
  }

  const insertRow: Record<string, unknown> = {
    wa_id: waId,
    country_id: input.countryId || MEM_COUNTRY_ID,
    organization_id: null,
    ...patch,
  }
  // organization_id may be required — pull from country if possible
  const { data: country } = await supabase
    .from('countries')
    .select('id, organization_id')
    .eq('id', input.countryId || MEM_COUNTRY_ID)
    .maybeSingle()
  if (country?.organization_id) {
    insertRow.organization_id = country.organization_id
    insertRow.country_id = country.id
  }

  const { error: insertError } = await supabase
    .from('intake_sessions')
    .insert(insertRow)
  if (insertError) {
    logEvent('pro_share', 'warn', 'hold_insert_failed', {
      waId,
      error: insertError.message,
    })
  }
}

export async function sendProShareInviteTemplate(input: {
  waId: string
  ticketId: string
  forceDryRun?: boolean
}): Promise<{
  ok: boolean
  dryRun: boolean
  error?: string
  waMessageId: string | null
}> {
  const templateName = defaultProShareTemplateName()
  const send = await sendWhatsAppTemplate({
    toWaId: input.waId,
    templateName,
    languageCode: defaultProShareTemplateLang(),
    ticketId: input.ticketId,
    purpose: 'ops_reply',
    forceDryRun: input.forceDryRun,
  })

  memAddInboxMessage({
    wa_id: normalizePhoneDigits(input.waId) || input.waId,
    direction: 'outbound',
    body: `[תבנית] ${templateName}`,
    ticket_id: input.ticketId,
  })

  if (await supabaseReady()) {
    const supabase = createSystemClient('pro_share_template_msg')
    await supabase.from('inbox_messages').insert({
      country_id: MEM_COUNTRY_ID,
      wa_id: normalizePhoneDigits(input.waId) || input.waId,
      direction: 'outbound',
      body: `[תבנית] ${templateName}`,
      ticket_id: input.ticketId,
    })
  }

  return {
    ok: send.ok,
    dryRun: Boolean(send.dryRun),
    error: send.error,
    waMessageId: send.waMessageId,
  }
}

/** Deliver held summary + media after the pro taps «אשר קבלה». */
export async function deliverPendingProShare(input: {
  waId: string
  pack: PendingSharePack
  forceDryRun?: boolean
}): Promise<{
  ok: boolean
  sends: Array<{ kind: string; ok: boolean; dryRun: boolean }>
}> {
  const waId = normalizePhoneDigits(input.waId) || input.waId
  const forceDryRun = Boolean(input.forceDryRun)
  const sends: Array<{ kind: string; ok: boolean; dryRun: boolean }> = []

  const textSend = await sendWhatsAppText({
    toWaId: waId,
    text: input.pack.summary,
    forceDryRun,
    purpose: 'ops_reply',
    ticketId: input.pack.ticketId,
  })
  sends.push({
    kind: 'text',
    ok: textSend.ok,
    dryRun: Boolean(textSend.dryRun),
  })
  memAddInboxMessage({
    wa_id: waId,
    direction: 'outbound',
    body: input.pack.summary,
    ticket_id: input.pack.ticketId,
  })

  for (const item of input.pack.media.slice(0, 8)) {
    const mediaSend = await sendWhatsAppMedia({
      toWaId: waId,
      kind: item.kind,
      link: item.url,
      caption: item.caption ?? null,
      forceDryRun,
      purpose: 'ops_reply',
    })
    sends.push({
      kind: item.kind,
      ok: mediaSend.ok,
      dryRun: Boolean(mediaSend.dryRun),
    })
    memAddInboxMessage({
      wa_id: waId,
      direction: 'outbound',
      body: `מדיה (${item.kind})`,
      ticket_id: input.pack.ticketId,
      media_url: item.url,
      media_kind: item.kind,
    })
  }

  const allOk = sends.every((s) => s.ok)
  if (allOk) {
    const memHit = memListSessions().find((s) => phonesMatch(s.wa_id, waId))
    if (memHit) {
      const live = memGetSession(memHit.wa_id)
      if (live) {
        memUpsertSession({
          ...live,
          draft_payload: clearPendingShare(live.draft_payload),
        })
      }
    }

    if (await supabaseReady()) {
      const supabase = createSystemClient('pro_share_deliver')
      const { data: row } = await supabase
        .from('intake_sessions')
        .select('id, draft_payload')
        .eq('wa_id', waId)
        .maybeSingle()
      if (row?.id) {
        await supabase
          .from('intake_sessions')
          .update({
            draft_payload: clearPendingShare(
              (row.draft_payload as Record<string, unknown> | null) ?? null,
            ),
            updated_at: new Date().toISOString(),
          })
          .eq('id', row.id)
      }
      await supabase.from('inbox_messages').insert({
        country_id: MEM_COUNTRY_ID,
        wa_id: waId,
        direction: 'outbound',
        body: input.pack.summary,
        ticket_id: input.pack.ticketId,
      })
    }
  }

  logEvent('pro_share', 'info', 'delivered', {
    waId,
    ticketId: input.pack.ticketId,
    mediaCount: input.pack.media.length,
    ok: allOk,
  })

  return {
    ok: allOk,
    sends,
  }
}

/** Send pack immediately when the Meta care window is already open. */
export async function sendProSharePackLive(input: {
  waId: string
  pack: PendingSharePack
  forceDryRun?: boolean
}): Promise<{
  ok: boolean
  dryRun: boolean
  sends: Array<{ kind: string; ok: boolean; dryRun: boolean }>
}> {
  const result = await deliverPendingProShare({
    waId: input.waId,
    pack: input.pack,
    forceDryRun: input.forceDryRun,
  })
  return {
    ok: result.ok,
    dryRun: result.sends.every((s) => s.dryRun) || Boolean(input.forceDryRun),
    sends: result.sends,
  }
}
