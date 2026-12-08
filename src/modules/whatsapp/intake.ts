import type { SupabaseClient } from '@supabase/supabase-js'
import { createSystemClient } from '@/lib/supabase/system'
import {
  memAddMessage,
  memDedupe,
  memGetSession,
  memLinkStorePhone,
  memListTickets,
  memUpsertSession,
  MEM_COUNTRY_ID,
  MEM_ORG_ID,
  supabaseReady,
} from '@/lib/data/memory-store'
import { logEvent } from '@/lib/logging'
import {
  normalizeTicketCategory,
  parseStoreCodeFromText,
} from '@/modules/tickets/constants'
import { canonicalStoreCode } from '@/modules/stores/israel-stores'
import {
  managerNameForStoreCode,
  resolveManagerStoreByPhone,
} from '@/modules/stores/manager-identity'
import { createTicket } from '@/modules/tickets/service'
import {
  findPossibleDuplicateTicket,
  runIntakeAgent,
  type IntakeDecision,
} from './agent'
import { waCopy } from './copy'
import { enhanceWhatsAppMessage, type WhatsAppAiSituation } from './ai'
import { intakeLanguage, type ReportLanguage } from './spoken-language'
import { resolveInboundMediaUrl } from './media'
import { inferSourceFromText } from './parse'
import { sendWhatsAppText } from './send'
import { resolveWhatsAppPhoneNumberId } from './phone-number-id'
import type { InboundMessage, IntakeResult, IntakeState, TicketSource } from './types'
import { humanPauseUntilIso, isHumanPauseActive } from './human-pause'
import { handoffReply, isStatusQuestion, statusReply, voiceNeedsReviewReply } from './intent'
import { transcribeVoice } from './voice'
import { spendForTicket } from '@/lib/data/ops-ledger'
import { hydrateOpsLedger } from '@/lib/data/ops-db'
import { decideBundleVisit, parseVisitButton } from '@/modules/recommendations/commit'
import { landVoiceReview, lookupStore, routeInboundToDesk } from './desk-route'
import { listProfessionals, upsertProfessional } from '@/modules/professionals/service'
import { lockedEngagementFor } from '@/modules/engagements/service'
import {
  STORE_RATE_PRO_PROMPT,
  STORE_RATE_PRO_REPROMPT,
  STORE_RATE_PRO_THANKS,
  STORE_REJECT_THANKS,
  applyStoreProRating,
  parseProRatingReply,
} from '@/modules/tickets/store-pro-rating'
import {
  mergeStorePersonNote,
  parseStorePerson,
} from './store-person'
import { isAriSender, phonesMatch, splitSpokenFaults } from './classify'
import { isNonIssueAck } from './non-issue'
import {
  FOLLOWUP_ALL_OK_ACK,
  FOLLOWUP_WANT_UPDATE_ACK,
  isFollowupAllOkReply,
  isFollowupWantUpdateReply,
  isProShareApproveReply,
} from './templates'
import {
  deliverPendingProShare,
  draftHasPendingShare,
  parsePendingShare,
} from '@/modules/inbox/pro-share'

/** Held outbound that must survive session expiry until the recipient taps. */
function draftHasHeldOutbound(
  draft: Record<string, unknown> | null | undefined,
): boolean {
  if (draftHasPendingShare(draft)) return true
  const notice = draft?.pending_notice
  return typeof notice === 'string' && notice.trim().length > 0
}
import type { ReporterTicket } from './intent'
import {
  confirmStoreFix,
  rejectStoreFix,
} from '@/modules/tickets/store-confirm'
import {
  formatAwaitingConfirmChoice,
  isStoreConfirmReply,
  isStoreRejectReply,
  parseStoreConfirmButtonId,
  parseStoreRejectButtonId,
} from '@/modules/tickets/wa-store-confirm'
import { resolveStoreConfirmTarget } from '@/modules/tickets/wa-store-confirm-resolve'
import { getById } from '@/modules/tickets/service'
import { normalizePhoneDigits } from '@/lib/phone'

function ticketSpendApproved(ticketId: string): boolean | null {
  const spend = spendForTicket(ticketId)
  if (!spend) return null
  return spend.status === 'approved' && !spend.needsReapproval
}

function phoneTail(waId: string): string {
  const digits = normalizePhoneDigits(waId) || waId.replace(/\D/g, '')
  return digits.slice(-9)
}

const CLOSED_STATUSES = new Set(['closed', 'cancelled'])

/** Open tickets for this WhatsApp sender — Supabase first, memory fallback. */
async function listOpenTicketsForReporter(
  supabase: SupabaseClient | null,
  waId: string,
): Promise<ReporterTicket[]> {
  if (!supabase) {
    const tail = phoneTail(waId)
    return memListTickets()
      .filter(
        (ticket) =>
          ticket.reporter_phone?.includes(tail) &&
          !CLOSED_STATUSES.has(ticket.status),
      )
      .slice(0, 3)
      .map((ticket) => ({
        displayNumber: ticket.display_number || ticket.id.slice(0, 8),
        status: ticket.status,
        spendApproved: ticketSpendApproved(ticket.id),
      }))
  }

  try {
    await hydrateOpsLedger()
  } catch {
    // Spend status is best-effort; ticket list still matters.
  }

  const digits = normalizePhoneDigits(waId)
  const tail = phoneTail(waId)
  const phoneClauses: string[] = []
  if (digits) phoneClauses.push(`reporter_phone.eq.${digits}`)
  if (tail && tail.length >= 8) {
    phoneClauses.push(`reporter_phone.ilike.%${tail}`)
  }
  if (digits?.startsWith('972') && digits.length >= 12) {
    phoneClauses.push(`reporter_phone.eq.0${digits.slice(3)}`)
  }
  if (phoneClauses.length === 0) return []

  const { data, error } = await supabase
    .from('tickets')
    .select('id, display_number, status, reporter_phone')
    .or(phoneClauses.join(','))
    .not('status', 'in', '(closed,cancelled)')
    .order('created_at', { ascending: false })
    .limit(5)

  if (error) {
    logEvent('whatsapp:intake', 'warn', 'status_tickets_query_failed', {
      error: error.message,
    })
    const tailMem = phoneTail(waId)
    return memListTickets()
      .filter(
        (ticket) =>
          ticket.reporter_phone?.includes(tailMem) &&
          !CLOSED_STATUSES.has(ticket.status),
      )
      .slice(0, 3)
      .map((ticket) => ({
        displayNumber: ticket.display_number || ticket.id.slice(0, 8),
        status: ticket.status,
        spendApproved: ticketSpendApproved(ticket.id),
      }))
  }

  return (data ?? [])
    .filter((row) =>
      phonesMatch(waId, String(row.reporter_phone ?? '')),
    )
    .slice(0, 3)
    .map((row) => ({
      displayNumber:
        (row.display_number as string | null) ||
        String(row.id).slice(0, 8),
      status: String(row.status),
      spendApproved: ticketSpendApproved(String(row.id)),
    }))
}

function attachmentKindFromMedia(
  mediaKind: InboundMessage['mediaKind'] | undefined,
): 'image' | 'video' | 'document' | 'audio' {
  if (mediaKind === 'document') return 'document'
  if (mediaKind === 'video') return 'video'
  if (mediaKind === 'audio') return 'audio'
  return 'image'
}

type CountryRow = {
  id: string
  organization_id: string
  code: string
  whatsapp_phone_number_id: string | null
  whatsapp_access_token: string | null
}

function copyForInbound(
  text: string | null | undefined,
  country?: Pick<CountryRow, 'code'> | null,
): { lang: ReportLanguage; copy: ReturnType<typeof waCopy> } {
  const lang = intakeLanguage(text, country?.code)
  return { lang, copy: waCopy(lang) }
}

type StoreRow = {
  id: string
  code: string
  name: string
  organization_id: string
  country_id: string
  region_id: string
}

type SessionRow = {
  id: string
  organization_id: string
  country_id: string
  wa_id: string
  store_id: string | null
  store_code: string | null
  customer_name: string | null
  state: IntakeState
  pending_description: string | null
  clarification_count: number
  draft_payload: Record<string, unknown> | null
  active_ticket_id: string | null
  /** Bamakor-style: media held until ticket create. */
  pending_media_url: string | null
  pending_media_kind: InboundMessage['mediaKind']
  /** OC-22 desk thread separation. */
  thread_kind: 'store_manager' | 'pro_coord' | 'ops_broadcast'
  bot_mode: 'auto' | 'paused' | 'never'
  linked_professional_id: string | null
  linked_ticket_id: string | null
  human_takeover: boolean
  human_takeover_until: string | null
  expires_at: string
}

const SESSION_SELECT =
  'id, organization_id, country_id, wa_id, store_id, store_code, customer_name, state, pending_description, clarification_count, draft_payload, active_ticket_id, pending_media_url, pending_media_kind, thread_kind, bot_mode, linked_professional_id, linked_ticket_id, human_takeover, human_takeover_until, expires_at'

const SESSION_SELECT_LEGACY =
  'id, organization_id, country_id, wa_id, store_id, store_code, state, pending_description, human_takeover, expires_at'

function isMissingColumnError(error: { message?: string } | null, col: string) {
  return Boolean(error?.message && error.message.includes(col))
}

/** Prod may lag OC-22 / media / draft columns — fall back to legacy select/writes. */
function isIntakeSessionSchemaGap(error: { message?: string } | null) {
  return (
    isMissingColumnError(error, 'clarification_count') ||
    isMissingColumnError(error, 'draft_payload') ||
    isMissingColumnError(error, 'active_ticket_id') ||
    isMissingColumnError(error, 'human_takeover_until') ||
    isMissingColumnError(error, 'pending_media_url') ||
    isMissingColumnError(error, 'pending_media_kind') ||
    isMissingColumnError(error, 'thread_kind') ||
    isMissingColumnError(error, 'bot_mode') ||
    isMissingColumnError(error, 'linked_professional_id') ||
    isMissingColumnError(error, 'linked_ticket_id') ||
    isMissingColumnError(error, 'customer_name') ||
    isMissingColumnError(error, 'last_inbound')
  )
}

function stripIntakeSessionSchemaGapCols(row: Record<string, unknown>) {
  delete row.clarification_count
  delete row.draft_payload
  delete row.active_ticket_id
  delete row.human_takeover_until
  delete row.pending_media_url
  delete row.pending_media_kind
  delete row.thread_kind
  delete row.bot_mode
  delete row.linked_professional_id
  delete row.linked_ticket_id
  delete row.customer_name
  delete row.last_inbound
}

async function selectSession(
  supabase: SupabaseClient,
  countryId: string,
  waId: string,
) {
  let { data, error } = await supabase
    .from('intake_sessions')
    .select(SESSION_SELECT)
    .eq('country_id', countryId)
    .eq('wa_id', waId)
    .maybeSingle()
  if (error && isIntakeSessionSchemaGap(error)) {
    ;({ data, error } = await supabase
      .from('intake_sessions')
      .select(SESSION_SELECT_LEGACY)
      .eq('country_id', countryId)
      .eq('wa_id', waId)
      .maybeSingle())
  }
  if (error) throw new Error(error.message)
  return data
}

const DEMO_COUNTRY: CountryRow = {
  id: MEM_COUNTRY_ID,
  organization_id: MEM_ORG_ID,
  code: 'IL',
  whatsapp_phone_number_id:
    process.env.NEXT_PUBLIC_WA_PHONE_NUMBER_ID ||
    process.env.WHATSAPP_PHONE_NUMBER_ID ||
    null,
  whatsapp_access_token: null,
}

function admin(): SupabaseClient {
  return createSystemClient('whatsapp_intake')
}

void DEMO_COUNTRY

function isIdentityOnly(text: string | null, storeCode: string): boolean {
  if (!text) return false
  const compact = text.toUpperCase().replace(/\s+/g, '')
  const bare = text.replace(/\s+/g, '')
  const hinted = parseStoreCodeFromText(text)
  const hintedCanonical = hinted ? canonicalStoreCode(hinted) : null
  return (
    compact === `STORE_${storeCode}` ||
    bare === storeCode ||
    (hintedCanonical === storeCode &&
      (bare === hinted || compact === `STORE_${hinted}`)) ||
    /^STORE[_\s-]?\d{1,6}$/i.test(text.trim())
  )
}

/** Prefer current-message media; fall back to Bamakor-style session stash. */
function resolveEffectiveMedia(
  message: InboundMessage,
  session: SessionRow,
): {
  mediaUrl: string | null
  mediaKind: InboundMessage['mediaKind']
} {
  if (message.mediaUrl) {
    return {
      mediaUrl: message.mediaUrl,
      mediaKind: message.mediaKind ?? null,
    }
  }
  return {
    mediaUrl: session.pending_media_url,
    mediaKind: session.pending_media_kind,
  }
}

/** HARD proof gate: ticket opens only with photo or video (not voice/document alone). */
export function isProofMediaKind(
  kind: InboundMessage['mediaKind'] | undefined | null,
): boolean {
  return kind === 'image' || kind === 'video'
}

export function hasProofMedia(
  message: InboundMessage,
  session: Pick<SessionRow, 'pending_media_url' | 'pending_media_kind'>,
): boolean {
  if (message.mediaUrl && isProofMediaKind(message.mediaKind)) return true
  return Boolean(
    session.pending_media_url && isProofMediaKind(session.pending_media_kind),
  )
}

async function stashInboundMedia(
  supabase: SupabaseClient | null,
  session: SessionRow,
  message: InboundMessage,
): Promise<SessionRow> {
  if (!message.mediaUrl) return session
  await updateSession(supabase, session, {
    pending_media_url: message.mediaUrl,
    pending_media_kind: message.mediaKind ?? 'image',
  })
  return {
    ...session,
    pending_media_url: message.mediaUrl,
    pending_media_kind: message.mediaKind ?? 'image',
  }
}

function sessionFromMem(
  waId: string,
  country: CountryRow,
  existing: NonNullable<ReturnType<typeof memGetSession>>,
): SessionRow {
  return {
    id: `mem-${waId}`,
    organization_id: MEM_ORG_ID,
    country_id: existing.country_id || country.id,
    wa_id: existing.wa_id,
    store_id: existing.store_id,
    store_code: existing.store_code,
    customer_name: existing.customer_name ?? null,
    state: existing.state,
    pending_description: existing.pending_description,
    clarification_count: existing.clarification_count ?? 0,
    draft_payload: existing.draft_payload ?? null,
    active_ticket_id: existing.active_ticket_id ?? null,
    pending_media_url: existing.pending_media_url ?? null,
    pending_media_kind: existing.pending_media_kind ?? null,
    thread_kind: existing.thread_kind ?? 'store_manager',
    bot_mode: existing.bot_mode ?? 'auto',
    linked_professional_id: existing.linked_professional_id ?? null,
    linked_ticket_id: existing.linked_ticket_id ?? null,
    human_takeover: Boolean(existing.human_takeover),
    human_takeover_until: existing.human_takeover_until ?? null,
    expires_at: existing.expires_at,
  }
}

function normalizeSessionRow(row: Record<string, unknown>): SessionRow {
  const kind = row.pending_media_kind
  const pendingKind =
    kind === 'image' || kind === 'video' || kind === 'document' || kind === 'audio'
      ? kind
      : null
  return {
    id: String(row.id),
    organization_id: String(row.organization_id),
    country_id: String(row.country_id),
    wa_id: String(row.wa_id),
    store_id: (row.store_id as string | null) ?? null,
    store_code: (row.store_code as string | null) ?? null,
    customer_name: (row.customer_name as string | null) ?? null,
    state: row.state as IntakeState,
    pending_description: (row.pending_description as string | null) ?? null,
    clarification_count: Number(row.clarification_count ?? 0),
    draft_payload: (row.draft_payload as Record<string, unknown> | null) ?? null,
    active_ticket_id: (row.active_ticket_id as string | null) ?? null,
    pending_media_url: (row.pending_media_url as string | null) ?? null,
    pending_media_kind: pendingKind,
    thread_kind:
      row.thread_kind === 'pro_coord' || row.thread_kind === 'ops_broadcast'
        ? row.thread_kind
        : 'store_manager',
    bot_mode:
      row.bot_mode === 'paused' || row.bot_mode === 'never'
        ? row.bot_mode
        : 'auto',
    linked_professional_id:
      (row.linked_professional_id as string | null) ?? null,
    linked_ticket_id: (row.linked_ticket_id as string | null) ?? null,
    human_takeover: Boolean(row.human_takeover),
    human_takeover_until: (row.human_takeover_until as string | null) ?? null,
    expires_at: String(row.expires_at),
  }
}

export async function resolveCountryByPhoneNumberId(
  supabase: SupabaseClient | null,
  phoneNumberId: string | null,
): Promise<CountryRow | null> {
  const strict =
    process.env.NODE_ENV === 'production' &&
    process.env.MAINTAINOS_FORCE_MEMORY !== '1' &&
    process.env.MAINTAINOS_WA_DEV_BYPASS !== '1'

  if (!supabase) {
    const { memResolveCountryByPhoneNumberId } = await import(
      '@/lib/data/memory-store'
    )
    return memResolveCountryByPhoneNumberId(phoneNumberId)
  }

  const id = phoneNumberId?.trim() || null
  if (!id) {
    if (strict) return null
    const envId =
      process.env.NEXT_PUBLIC_WA_PHONE_NUMBER_ID ||
      process.env.WHATSAPP_PHONE_NUMBER_ID ||
      null
    if (!envId) return null
    const { data } = await supabase
      .from('countries')
      .select(
        'id, organization_id, code, whatsapp_phone_number_id, whatsapp_access_token',
      )
      .eq('whatsapp_phone_number_id', envId)
      .maybeSingle()
    return (data as CountryRow) ?? null
  }

  const { data } = await supabase
    .from('countries')
    .select(
      'id, organization_id, code, whatsapp_phone_number_id, whatsapp_access_token',
    )
    .eq('whatsapp_phone_number_id', id)
    .maybeSingle()
  if (data) return data as CountryRow

  // After reconnecting a number to a new Meta app, phone_number_id changes.
  // If the webhook ID matches the live env ID, route to IL and heal the DB row
  // so the next message matches on the primary lookup.
  const envId = (
    process.env.WHATSAPP_PHONE_NUMBER_ID ||
    process.env.NEXT_PUBLIC_WA_PHONE_NUMBER_ID ||
    ''
  ).trim()
  if (envId && id === envId) {
    const { data: il } = await supabase
      .from('countries')
      .select(
        'id, organization_id, code, whatsapp_phone_number_id, whatsapp_access_token',
      )
      .eq('code', 'IL')
      .maybeSingle()
    if (il) {
      const { error: healErr } = await supabase
        .from('countries')
        .update({ whatsapp_phone_number_id: id })
        .eq('id', il.id)
      if (healErr) {
        logEvent('whatsapp:intake', 'warn', 'phone_number_id_heal_failed', {
          countryId: il.id,
          phoneNumberId: id,
          error: healErr.message,
        })
      } else {
        logEvent('whatsapp:intake', 'info', 'phone_number_id_healed', {
          countryId: il.id,
          phoneNumberId: id,
          previous: il.whatsapp_phone_number_id,
        })
      }
      return { ...(il as CountryRow), whatsapp_phone_number_id: id }
    }
  }

  return null
}

export async function resolveStoreByCode(
  supabase: SupabaseClient | null,
  countryId: string,
  code: string,
): Promise<StoreRow | null> {
  if (!supabase) {
    const { memFindStoreByCodeInCountry } = await import('@/lib/data/memory-store')
    const s = memFindStoreByCodeInCountry(countryId, code)
    if (!s) return null
    return {
      id: s.id,
      code: s.code,
      name: s.name,
      organization_id: s.organization_id ?? MEM_ORG_ID,
      country_id: s.country_id,
      region_id: s.region_id,
    }
  }

  const lookup = canonicalStoreCode(code)
  const { data } = await supabase
    .from('stores')
    .select('id, code, name, organization_id, country_id, region_id')
    .eq('country_id', countryId)
    .in('code', lookup === code ? [code] : [lookup, code])
    .eq('is_active', true)
    .limit(1)
    .maybeSingle()
  return (data as StoreRow) ?? null
}

/** Hybrid identity step 1: known wa_id → store_phones mapping. */
export async function resolveStoreByWaId(
  supabase: SupabaseClient | null,
  waId: string,
  countryId?: string | null,
): Promise<StoreRow | null> {
  if (!waId) return null
  if (!supabase) {
    const { memResolveStoreByWaId } = await import('@/lib/data/memory-store')
    return memResolveStoreByWaId(waId, countryId ?? null)
  }
  const q = supabase
    .from('store_phones')
    .select(
      'store_id, is_primary, stores ( id, code, name, organization_id, country_id, region_id )',
    )
    .eq('wa_id', waId)
    .eq('is_primary', true)
  const { data } = await q.limit(1).maybeSingle()
  const stores = data?.stores as StoreRow | StoreRow[] | null | undefined
  if (!stores) return null
  const store = Array.isArray(stores) ? stores[0] ?? null : stores
  if (countryId && store && store.country_id !== countryId) return null
  return store
}

async function linkStorePhone(
  supabase: SupabaseClient | null,
  country: CountryRow,
  waId: string,
  store: StoreRow,
) {
  if (!waId || !store.id) return
  const manager = await resolveManagerStoreByPhone(waId)
  if (!manager || canonicalStoreCode(manager.code) !== canonicalStoreCode(store.code)) return
  if (!supabase) {
    memLinkStorePhone(waId, store.id, country.id)
    return
  }
  try {
    await supabase
      .from('store_phones')
      .update({ is_primary: false })
      .eq('store_id', store.id)
      .eq('is_primary', true)
      .neq('wa_id', waId)

    const { data: existing } = await supabase
      .from('store_phones')
      .select('id, store_id')
      .eq('wa_id', waId)
      .limit(1)
      .maybeSingle()
    if (existing?.store_id === store.id) {
      await supabase
        .from('store_phones')
        .update({ is_primary: true, label: 'מנהל חנות' })
        .eq('id', existing.id)
      return
    }
    if (existing) {
      await supabase
        .from('store_phones')
        .update({
          store_id: store.id,
          is_primary: true,
          label: 'מנהל חנות',
        })
        .eq('id', existing.id)
      return
    }
    await supabase.from('store_phones').insert({
      store_id: store.id,
      wa_id: waId,
      is_primary: true,
      label: 'מנהל חנות',
    })
  } catch (e) {
    logEvent('whatsapp:intake', 'warn', 'store_phone_link_failed', {
      error: e instanceof Error ? e.message : 'unknown',
    })
  }
}

async function markProcessed(
  supabase: SupabaseClient | null,
  messageId: string,
  countryId: string,
): Promise<boolean> {
  if (!supabase) {
    return !memDedupe(messageId)
  }
  const { error } = await supabase.from('processed_webhooks').insert({
    message_id: messageId,
    country_id: countryId,
  })
  if (error) {
    if (error.code === '23505') return false
    throw new Error(`processed_webhooks insert failed: ${error.message}`)
  }
  return true
}

async function logWhatsAppMessage(params: {
  supabase: SupabaseClient | null
  country: CountryRow
  session: SessionRow | null
  waId: string
  direction: 'inbound' | 'outbound'
  body: string | null
  metaMessageId: string | null
  mediaKind?: string | null
  mediaRef?: string | null
  ticketId?: string | null
}) {
  const {
    supabase,
    country,
    session,
    waId,
    direction,
    body,
    metaMessageId,
    mediaKind,
    mediaRef,
    ticketId,
  } = params
  const text = typeof body === 'string' ? body.trim() : ''
  const hasMedia = Boolean(mediaRef)
  if (!text && !hasMedia) return
  const bodyText =
    text ||
    (mediaKind === 'image'
      ? '📷 תמונה'
      : mediaKind === 'video'
        ? '🎬 וידאו'
        : mediaKind === 'audio'
          ? '🎤 הודעה קולית'
          : mediaKind === 'document'
            ? '📄 מסמך'
            : 'מדיה')

  if (!supabase) {
    try {
      const { memAddInboxMessage } = await import('@/lib/data/memory-store')
      memAddInboxMessage({
        wa_id: waId,
        direction,
        body: bodyText,
        ticket_id: ticketId ?? null,
        media_url: mediaRef ?? null,
        media_kind:
          mediaKind === 'image' ||
          mediaKind === 'video' ||
          mediaKind === 'document' ||
          mediaKind === 'audio'
            ? mediaKind
            : null,
      })
    } catch {
      /* memory mirror optional */
    }
    return
  }

  try {
    const row: Record<string, unknown> = {
      organization_id: country.organization_id,
      country_id: country.id,
      wa_id: waId,
      direction,
      body: bodyText,
      meta_message_id: metaMessageId,
      media_kind: mediaKind ?? null,
      media_ref: mediaRef ?? null,
      media_url: mediaRef ?? null,
      ticket_id: ticketId ?? null,
      intake_session_id: session && !session.id.startsWith('mem-') ? session.id : null,
    }
    const { error } = await supabase.from('whatsapp_messages').insert(row)
    if (
      error &&
      (isMissingColumnError(error, 'media_ref') ||
        isMissingColumnError(error, 'media_url'))
    ) {
      delete row.media_ref
      delete row.media_url
      await supabase.from('whatsapp_messages').insert(row)
    }
  } catch {
    // Table may not exist pre-migration — non-fatal
  }

  // Mirror into desk inbox so ops sees bot Q&A without a separate merge path.
  try {
    const inboxRow: Record<string, unknown> = {
      country_id: country.id,
      wa_id: waId,
      direction,
      body: bodyText,
      ticket_id: ticketId ?? null,
      media_url: mediaRef ?? null,
      media_kind: mediaKind ?? null,
    }
    const { error: inboxError } = await supabase
      .from('inbox_messages')
      .insert(inboxRow)
    if (
      inboxError &&
      (isMissingColumnError(inboxError, 'media_url') ||
        isMissingColumnError(inboxError, 'media_kind'))
    ) {
      delete inboxRow.media_url
      delete inboxRow.media_kind
      await supabase.from('inbox_messages').insert(inboxRow)
    }
  } catch {
    /* inbox_messages may be missing — listSessionMessages still merges whatsapp_messages */
  }
}

async function getOrCreateSession(
  supabase: SupabaseClient | null,
  country: CountryRow,
  waId: string,
): Promise<SessionRow> {
  const now = Date.now()
  if (!supabase) {
    const existing = memGetSession(waId)
    if (existing) {
      const expired = new Date(existing.expires_at).getTime() < now
      if (!expired && existing.state !== 'done') {
        return sessionFromMem(waId, country, existing)
      }
      // Keep a just-completed session so a follow-up photo attaches to the ticket.
      if (!expired && existing.state === 'done' && existing.active_ticket_id) {
        return sessionFromMem(waId, country, existing)
      }
      // Never wipe a held pro-share / follow-up pack — expiry must not drop delivery.
      if (draftHasHeldOutbound(existing.draft_payload)) {
        return sessionFromMem(waId, country, existing)
      }
    }
    const session = memUpsertSession({
      wa_id: waId,
      country_id: country.id,
      store_id: null,
      store_code: null,
      state: 'awaiting_store',
      pending_description: null,
      clarification_count: 0,
      draft_payload: null,
      active_ticket_id: null,
      pending_media_url: null,
      pending_media_kind: null,
      human_takeover: false,
      human_takeover_until: null,
    })
    return sessionFromMem(waId, country, session)
  }

  const existing = await selectSession(supabase, country.id, waId)

  if (existing) {
    const expired = new Date(existing.expires_at).getTime() < now
    const row = normalizeSessionRow(existing as Record<string, unknown>)
    if (!expired && row.state !== 'done') {
      return row
    }
    if (!expired && row.state === 'done' && row.active_ticket_id) {
      return row
    }
    // Preserve pending_share / pending_notice even when expires_at lapsed
    // (production bug: hold without TTL → אשר קבלה wiped the pack).
    if (draftHasHeldOutbound(row.draft_payload)) {
      return row
    }
    const resetPatch: Record<string, unknown> = {
      store_id: null,
      store_code: null,
      state: 'awaiting_store',
      pending_description: null,
      clarification_count: 0,
      draft_payload: null,
      active_ticket_id: null,
      pending_media_url: null,
      pending_media_kind: null,
      expires_at: new Date(now + 30 * 60 * 1000).toISOString(),
      updated_at: new Date().toISOString(),
    }
    let { data: updated, error } = await supabase
      .from('intake_sessions')
      .update(resetPatch)
      .eq('id', existing.id)
      .select(SESSION_SELECT)
      .single()
    if (error && isIntakeSessionSchemaGap(error)) {
      stripIntakeSessionSchemaGapCols(resetPatch)
      ;({ data: updated, error } = await supabase
        .from('intake_sessions')
        .update(resetPatch)
        .eq('id', existing.id)
        .select(SESSION_SELECT_LEGACY)
        .single())
    }
    if (error || !updated) throw new Error(error?.message || 'session reset failed')
    return normalizeSessionRow(updated as Record<string, unknown>)
  }

  const insertRow: Record<string, unknown> = {
    organization_id: country.organization_id,
    country_id: country.id,
    wa_id: waId,
    state: 'awaiting_store',
    clarification_count: 0,
    expires_at: new Date(now + 30 * 60 * 1000).toISOString(),
  }
  let { data: created, error } = await supabase
    .from('intake_sessions')
    .insert(insertRow)
    .select(SESSION_SELECT)
    .single()
  // Insert payload is lean; failure is almost always `.select(SESSION_SELECT)`
  // when OC-22 / draft columns are missing on prod.
  if (error && isIntakeSessionSchemaGap(error)) {
    stripIntakeSessionSchemaGapCols(insertRow)
    ;({ data: created, error } = await supabase
      .from('intake_sessions')
      .insert(insertRow)
      .select(SESSION_SELECT_LEGACY)
      .single())
  }
  if (error || !created) throw new Error(error?.message || 'session create failed')
  return normalizeSessionRow(created as Record<string, unknown>)
}

type SessionPatch = Partial<{
  store_id: string | null
  store_code: string | null
  customer_name: string | null
  state: IntakeState
  pending_description: string | null
  clarification_count: number
  draft_payload: Record<string, unknown> | null
  active_ticket_id: string | null
  pending_media_url: string | null
  pending_media_kind: InboundMessage['mediaKind']
  thread_kind: SessionRow['thread_kind']
  bot_mode: SessionRow['bot_mode']
  linked_professional_id: string | null
  linked_ticket_id: string | null
  last_inbound: string | null
  human_takeover: boolean
  human_takeover_until: string | null
}>

async function updateSession(
  supabase: SupabaseClient | null,
  session: SessionRow,
  patch: SessionPatch,
) {
  if (!supabase) {
    memUpsertSession({
      wa_id: session.wa_id,
      country_id: session.country_id,
      store_id: patch.store_id !== undefined ? patch.store_id : session.store_id,
      store_code:
        patch.store_code !== undefined ? patch.store_code : session.store_code,
      customer_name:
        patch.customer_name !== undefined
          ? patch.customer_name
          : session.customer_name,
      state: patch.state ?? session.state,
      pending_description:
        patch.pending_description !== undefined
          ? patch.pending_description
          : session.pending_description,
      clarification_count:
        patch.clarification_count ?? session.clarification_count,
      draft_payload:
        patch.draft_payload !== undefined
          ? patch.draft_payload
          : session.draft_payload,
      active_ticket_id:
        patch.active_ticket_id !== undefined
          ? patch.active_ticket_id
          : session.active_ticket_id,
      pending_media_url:
        patch.pending_media_url !== undefined
          ? patch.pending_media_url
          : session.pending_media_url,
      pending_media_kind:
        patch.pending_media_kind !== undefined
          ? patch.pending_media_kind
          : session.pending_media_kind,
      thread_kind:
        patch.thread_kind !== undefined
          ? patch.thread_kind
          : session.thread_kind,
      bot_mode:
        patch.bot_mode !== undefined ? patch.bot_mode : session.bot_mode,
      linked_professional_id:
        patch.linked_professional_id !== undefined
          ? patch.linked_professional_id
          : session.linked_professional_id,
      linked_ticket_id:
        patch.linked_ticket_id !== undefined
          ? patch.linked_ticket_id
          : session.linked_ticket_id,
      human_takeover:
        patch.human_takeover !== undefined
          ? patch.human_takeover
          : session.human_takeover,
      human_takeover_until:
        patch.human_takeover_until !== undefined
          ? patch.human_takeover_until
          : session.human_takeover_until,
      last_inbound: patch.last_inbound ?? undefined,
    })
    return
  }
  const dbPatch: Record<string, unknown> = {
    ...patch,
    expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    updated_at: new Date().toISOString(),
  }
  const { error } = await supabase
    .from('intake_sessions')
    .update(dbPatch)
    .eq('id', session.id)
  if (error && isIntakeSessionSchemaGap(error)) {
    stripIntakeSessionSchemaGapCols(dbPatch)
    const { error: retryError } = await supabase
      .from('intake_sessions')
      .update(dbPatch)
      .eq('id', session.id)
    if (retryError) throw new Error(retryError.message)
  }
}

async function createTicketFromIntake(params: {
  store: StoreRow
  country: CountryRow
  description: string
  decision: IntakeDecision
  mediaUrl: string | null
  mediaKind?: InboundMessage['mediaKind']
  waId: string
  messageId: string
  source: TicketSource
  inboundText: string | null
  useMemory: boolean
  language?: ReportLanguage
}): Promise<{
  ticketId: string
  displayNumber: string
  mediaFailed: boolean
}> {
  const {
    store,
    country,
    description,
    decision,
    mediaUrl,
    mediaKind,
    waId,
    messageId,
    source,
    inboundText,
    useMemory,
    language,
  } = params

  const summary = decision.summary || description
  const title =
    summary.length > 80 ? `${summary.slice(0, 77)}…` : summary || 'דיווח WhatsApp'

  const category = normalizeTicketCategory(decision.category)

  const manager = await resolveManagerStoreByPhone(waId)
  const reporterName =
    manager &&
    canonicalStoreCode(manager.code) === canonicalStoreCode(store.code) &&
    manager.managerName.trim()
      ? manager.managerName.trim()
      : null

  const ticketLanguage =
    language ??
    intakeLanguage(inboundText || description, country.code)

  const ticket = await createTicket({
    storeCode: store.code,
    storeId: store.id,
    countryCode: country.code,
    description: summary || description || '(תמונה ללא טקסט)',
    title,
    category,
    priority: decision.priority,
    source,
    reporterPhone: waId,
    reporterName: reporterName || undefined,
    language: ticketLanguage,
    aiSummary: summary,
    aiRaw: {
      ai: decision.ai,
      rules: decision.rules,
      provider: decision.provider,
      original: inboundText || description,
      asset: decision.asset,
    },
  })

  const displayNumber =
    ticket.display_number ||
    (ticket.number != null ? `OC-${ticket.number}` : `OC-${store.code}`)

  const supabase = useMemory ? null : admin()
  const accessToken =
    country.whatsapp_access_token ||
    process.env.WHATSAPP_ACCESS_TOKEN ||
    null

  const resolved = await resolveInboundMediaUrl({
    mediaUrl,
    mediaKind: mediaKind ?? null,
    accessToken,
    ticketId: ticket.id,
    supabase,
    useMemory,
  })
  const resolvedUrl = resolved.url
  const mediaFailed =
    Boolean(mediaUrl) &&
    (resolved.source === 'failed' ||
      resolved.source === 'stub' ||
      !resolvedUrl)

  if (useMemory) {
    memAddMessage(ticket.id, {
      channel: 'whatsapp',
      direction: 'inbound',
      body: inboundText || description,
      media_url: resolvedUrl,
      wa_message_id: messageId,
    })
  } else {
    try {
      const client = supabase ?? admin()
      await client.from('ticket_messages').insert({
        ticket_id: ticket.id,
        channel: 'whatsapp',
        direction: 'inbound',
        body: inboundText || description,
        wa_message_id: messageId,
        media_url: resolvedUrl,
        raw: {
          source,
          media_source: resolved.source,
          media_error: resolved.error ?? null,
          ai_summary: summary,
        },
      })
      if (resolvedUrl && !resolvedUrl.startsWith('meta-media:')) {
        await client.from('ticket_attachments').insert({
          ticket_id: ticket.id,
          url: resolvedUrl,
          kind: attachmentKindFromMedia(mediaKind),
        })
      }
    } catch (e) {
      console.error('[whatsapp] message persist failed', e)
    }
  }

  return { ticketId: ticket.id, displayNumber, mediaFailed }
}

/** Attach a follow-up photo/video to the ticket that was just opened. */
async function attachMediaToActiveTicket(params: {
  supabase: SupabaseClient | null
  session: SessionRow
  message: InboundMessage
  country: CountryRow
  options?: { skipOutboundGraph?: boolean }
}): Promise<IntakeResult> {
  const { supabase, session, message, country, options } = params
  const ticketId = session.active_ticket_id
  if (!ticketId || !message.mediaUrl) {
    return { ok: false, reply: null, error: 'no_active_ticket' }
  }

  const accessToken =
    country.whatsapp_access_token ||
    process.env.WHATSAPP_ACCESS_TOKEN ||
    null
  const useMemory = !supabase

  const resolved = await resolveInboundMediaUrl({
    mediaUrl: message.mediaUrl,
    mediaKind: message.mediaKind ?? null,
    accessToken,
    ticketId,
    supabase,
    useMemory,
  })
  const mediaFailed =
    resolved.source === 'failed' ||
    resolved.source === 'stub' ||
    !resolved.url

  let displayNumber = ticketId.slice(0, 8)
  try {
    const { getById } = await import('@/modules/tickets/service')
    const ticket = await getById(ticketId)
    if (ticket?.display_number) displayNumber = ticket.display_number
    else if (ticket?.number != null) displayNumber = `OC-${ticket.number}`
  } catch {
    /* keep short id */
  }

  const caption = message.text?.trim() || null

  if (useMemory) {
    memAddMessage(ticketId, {
      channel: 'whatsapp',
      direction: 'inbound',
      body: caption,
      media_url: resolved.url,
      wa_message_id: message.messageId,
    })
  } else {
    try {
      const client = supabase ?? admin()
      await client.from('ticket_messages').insert({
        ticket_id: ticketId,
        channel: 'whatsapp',
        direction: 'inbound',
        body: caption,
        wa_message_id: message.messageId,
        media_url: resolved.url,
        raw: {
          follow_up: true,
          media_source: resolved.source,
          media_error: resolved.error ?? null,
        },
      })
      if (resolved.url && !resolved.url.startsWith('meta-media:')) {
        await client.from('ticket_attachments').insert({
          ticket_id: ticketId,
          url: resolved.url,
          kind: attachmentKindFromMedia(message.mediaKind),
        })
      }
    } catch (e) {
      console.error('[whatsapp] follow-up media persist failed', e)
    }
  }

  // Refresh follow-up window
  await updateSession(supabase, session, {
    state: 'done',
    active_ticket_id: ticketId,
  })

  const { copy: mediaCopy } = copyForInbound(message.text, country)
  let reply = await craftIntakeReply(
    mediaCopy.mediaAttached(displayNumber),
    'intake_confirmed',
  )
  if (mediaFailed) {
    reply = await craftIntakeReply(mediaCopy.mediaNotSaved, 'intake_media_not_saved')
  }
  await sendReply(supabase, message, country, reply, ticketId, options, session)

  logEvent('whatsapp:intake', 'info', 'media_attached', {
    ticketId,
    displayNumber,
    mediaSource: resolved.source,
  })

  return {
    ok: true,
    reply,
    ticketId,
    displayNumber,
    state: 'done',
  }
}

/**
 * WhatsApp AI intake: hybrid store resolve → agent+rules → optional clarify → ticket.
 */
export async function processInboundMessage(
  message: InboundMessage,
  options?: { skipOutboundGraph?: boolean },
): Promise<IntakeResult> {
  try {
    const ready = await supabaseReady()
    const supabase = ready ? admin() : null
    const country = await resolveCountryByPhoneNumberId(
      supabase,
      message.phoneNumberId,
    )
    if (!country) {
      const reply = await craftIntakeReply(
        copyForInbound(message.text).copy.countryMissing,
        'intake_country_missing',
      )
      // Still try outbound so the reporter is not left without a reply.
      await sendWhatsAppText({
        toWaId: message.waId,
        text: reply,
        phoneNumberId:
          message.phoneNumberId ||
          process.env.WHATSAPP_PHONE_NUMBER_ID ||
          null,
        forceDryRun: options?.skipOutboundGraph === true,
        purpose: 'intake_reply',
      })
      return { ok: false, reply, error: 'country_missing' }
    }

    const isNew = await markProcessed(supabase, message.messageId, country.id)
    if (!isNew) {
      return { ok: true, duplicate: true, reply: null }
    }

    let session = await getOrCreateSession(supabase, country, message.waId)
    let text = message.text?.trim() || null

    // Known store managers keep a durable display name on the session.
    if (!session.customer_name?.trim()) {
      const manager = await resolveManagerStoreByPhone(message.waId)
      const managerName = manager?.managerName.trim() || null
      if (managerName) {
        await updateSession(supabase, session, { customer_name: managerName })
        session = { ...session, customer_name: managerName }
      }
    }

    await logWhatsAppMessage({
      supabase,
      country,
      session,
      waId: message.waId,
      direction: 'inbound',
      body: text,
      metaMessageId: message.messageId,
      mediaKind: message.mediaKind,
      mediaRef: message.mediaUrl,
    })
    await updateSession(supabase, session, {
      last_inbound: text || (message.mediaUrl ? '[media]' : null),
    })
    const followupAllOk = isFollowupAllOkReply(text)
    const followupWantUpdate = isFollowupWantUpdateReply(text)
    const pendingNotice = session.draft_payload?.pending_notice
    if (typeof pendingNotice === 'string' && pendingNotice.trim()) {
      const payload = { ...(session.draft_payload ?? {}) }
      delete payload.pending_notice
      await updateSession(supabase, session, { draft_payload: payload })
      session = { ...session, draft_payload: payload }
      // «הכל בסדר תודה»: discard held Ops notice; send Optical Center ack only.
      if (followupAllOk) {
        await sendReply(
          supabase,
          message,
          country,
          FOLLOWUP_ALL_OK_ACK,
          null,
          options,
          session,
        )
        return { ok: true, reply: FOLLOWUP_ALL_OK_ACK, state: session.state }
      }
      // Any other reply (incl. «אשמח לעדכון») delivers Ari/Ops held update.
      await sendReply(supabase, message, country, pendingNotice, null, options, session)
      if (followupWantUpdate) {
        return { ok: true, reply: pendingNotice, state: session.state }
      }
    } else if (followupAllOk) {
      await sendReply(
        supabase,
        message,
        country,
        FOLLOWUP_ALL_OK_ACK,
        null,
        options,
        session,
      )
      return { ok: true, reply: FOLLOWUP_ALL_OK_ACK, state: session.state }
    } else if (followupWantUpdate) {
      // Window reopened; no held notice — ack only so the button does not open a ticket.
      await sendReply(
        supabase,
        message,
        country,
        FOLLOWUP_WANT_UPDATE_ACK,
        null,
        options,
        session,
      )
      return { ok: true, reply: FOLLOWUP_WANT_UPDATE_ACK, state: session.state }
    }

    // Professional share invite: «אשר קבלה» → send held ticket summary + media.
    // Must run before pro_coord / human_takeover early returns.
    {
      const pendingShare = parsePendingShare(
        session.draft_payload as Record<string, unknown> | null,
      )
      if (
        pendingShare &&
        (isProShareApproveReply(text) ||
          isProShareApproveReply(message.interactiveId))
      ) {
        const forceDry =
          options?.skipOutboundGraph === true ||
          process.env.MAINTAINOS_FORCE_MEMORY === '1'
        const delivered = await deliverPendingProShare({
          waId: message.waId,
          pack: pendingShare,
          forceDryRun: forceDry,
        })
        logEvent('whatsapp:intake', 'info', 'pro_share_delivered', {
          waId: message.waId,
          ticketId: pendingShare.ticketId,
          ok: delivered.ok,
          mediaCount: pendingShare.media.length,
        })
        // Refresh session draft after clear
        const refreshed = memGetSession(message.waId)
        if (refreshed) {
          session = {
            ...session,
            draft_payload: refreshed.draft_payload ?? null,
          }
        }
        return {
          ok: true,
          reply: pendingShare.summary,
          state: session.state,
          ticketId: pendingShare.ticketId,
        }
      }
    }

    const visitButton = parseVisitButton(message.interactiveId)
    if (visitButton) {
      await hydrateOpsLedger()
      const decided = await decideBundleVisit({
        spendId: visitButton.spendId,
        approve: visitButton.approve,
        actor: 'מנהל סניף',
        senderPhone: message.waId,
      })
      await sendReply(supabase, message, country, decided.reply, null, options, session)
      return { ok: true, reply: decided.reply, state: session.state }
    }

    const storeCodeHint = text ? parseStoreCodeFromText(text) : null

    // OC-22: pro_coord / bot_mode=never — never run store intake or bot replies.
    {
      const { botShouldStaySilent } = await import('@/modules/inbox/thread-kinds')
      if (botShouldStaySilent(session)) {
        if (message.mediaUrl) {
          session = await stashInboundMedia(supabase, session, message)
        }
        logEvent('whatsapp:intake', 'info', 'pro_coord_bot_silent', {
          waId: message.waId,
          threadKind: session.thread_kind,
          botMode: session.bot_mode,
        })
        return { ok: true, reply: null, state: session.state }
      }
    }

    // Per-chat private window only — bot stays on for every other wa_id.
    // Expired / legacy permanent flags auto-clear so the bot resumes.
    if (session.human_takeover) {
      if (isHumanPauseActive(session)) {
        // Still stash media so ops/ticket can recover after the pause.
        if (message.mediaUrl) {
          session = await stashInboundMedia(supabase, session, message)
        }
        logEvent('whatsapp:intake', 'info', 'human_takeover_skip', {
          waId: message.waId,
          state: session.state,
          until: session.human_takeover_until,
        })
        console.info(
          '[whatsapp:intake] human_takeover_skip',
          JSON.stringify({
            waId: message.waId,
            until: session.human_takeover_until,
          }),
        )
        return { ok: true, reply: null, state: session.state }
      }

      await updateSession(supabase, session, {
        human_takeover: false,
        human_takeover_until: null,
      })
      session = {
        ...session,
        human_takeover: false,
        human_takeover_until: null,
      }
      logEvent('whatsapp:intake', 'info', 'human_takeover_auto_resume', {
        waId: message.waId,
        reason: 'pause_window_expired',
      })
    }

    if (message.mediaKind === 'audio' && !text) {
      const transcribed = await transcribeVoice(
        message.mediaUrl,
        country.whatsapp_access_token,
      )
      if (!transcribed.text) {
        const deskStore = lookupStore(session.store_code)
        // A failed transcript is a review task, not a break-fix ticket.
        if (message.mediaUrl) {
          await updateSession(supabase, session, {
            pending_media_url: message.mediaUrl,
            pending_media_kind: 'audio',
          })
        }
        await landVoiceReview({
          waId: message.waId,
          store: deskStore,
          dryRun: options?.skipOutboundGraph === true,
          ticketId: null,
        })
        const { lang: voiceLang } = copyForInbound(message.text, country)
        const reply = await craftIntakeReply(
          voiceNeedsReviewReply(voiceLang),
          'intake_voice_review',
        )
        await sendReply(
          supabase,
          message,
          country,
          reply,
          null,
          options,
          session,
        )
        return {
          ok: true,
          reply,
          state: session.state,
        }
      }
      message = { ...message, text: transcribed.text }
      text = transcribed.text
    }

    const spoken = message.text?.trim() || text

    // After store confirms a fix — wait for a 1–5 professional rating.
    if (session.state === 'awaiting_pro_rating') {
      const rating = parseProRatingReply(spoken)
      const ratingTicketId =
        typeof session.draft_payload?.ratingTicketId === 'string'
          ? session.draft_payload.ratingTicketId
          : session.active_ticket_id
      const ratingProfessionalId =
        typeof session.draft_payload?.ratingProfessionalId === 'string'
          ? session.draft_payload.ratingProfessionalId
          : null

      if (rating != null && ratingTicketId) {
        if (ratingProfessionalId) {
          await applyStoreProRating({
            ticketId: ratingTicketId,
            professionalId: ratingProfessionalId,
            rating,
          })
        } else {
          logEvent('whatsapp:intake', 'warn', 'store_pro_rating_missing_pro', {
            ticketId: ratingTicketId,
            waId: message.waId,
          })
        }
        await updateSession(supabase, session, {
          state: 'done',
          draft_payload: null,
          active_ticket_id: null,
        })
        const reply = await craftIntakeReply(
          STORE_RATE_PRO_THANKS,
          'intake_non_issue_ack',
        )
        await sendReply(
          supabase,
          message,
          country,
          reply,
          ratingTicketId,
          options,
          session,
        )
        return {
          ok: true,
          reply,
          ticketId: ratingTicketId,
          state: 'done',
        }
      }

      // Bare confirm/reject while awaiting rating falls through to those handlers
      // after clearing the rating wait so a new button tap still works.
      const ratingConfirmId = parseStoreConfirmButtonId(message.interactiveId)
      const ratingRejectId = parseStoreRejectButtonId(message.interactiveId)
      if (
        !ratingConfirmId &&
        !ratingRejectId &&
        !isStoreConfirmReply(spoken) &&
        !isStoreRejectReply(spoken)
      ) {
        const reply = await craftIntakeReply(
          STORE_RATE_PRO_REPROMPT,
          'intake_non_issue_ack',
        )
        await sendReply(supabase, message, country, reply, ratingTicketId, options, session)
        return { ok: true, reply, ticketId: ratingTicketId, state: 'awaiting_pro_rating' }
      }

      await updateSession(supabase, session, {
        state: 'done',
        draft_payload: null,
      })
      session = { ...session, state: 'done', draft_payload: null }
    }

    // Store confirms / rejects a resolved fix via WA — primary close path.
    // Skip free-text for Ari desk phones (their «לאשר» / «מאשר» is spend approval).
    // Button ids still go through sender authorization (webhook ≠ person auth).
    const confirmButtonId = parseStoreConfirmButtonId(message.interactiveId)
    const rejectButtonId = parseStoreRejectButtonId(message.interactiveId)
    const ariDesk = isAriSender(message.waId)
    const wantsConfirm =
      Boolean(confirmButtonId) ||
      (!ariDesk && !rejectButtonId && isStoreConfirmReply(spoken))
    const wantsReject =
      Boolean(rejectButtonId) ||
      (!ariDesk && !confirmButtonId && isStoreRejectReply(spoken))

    if (wantsConfirm || wantsReject) {
      const resolved = await resolveStoreConfirmTarget({
        interactiveId: message.interactiveId,
        waId: message.waId,
        supabase,
        mode: wantsReject ? 'reject' : 'confirm',
      })

      if (resolved.outcome === 'unauthorized') {
        const reply = await craftIntakeReply(
          'אין הרשאה לאשר או לדחות תקלה זו ממספר זה. פנו לארי אם זו טעות.',
          'intake_generic_error',
        )
        await sendReply(supabase, message, country, reply, null, options, session)
        logEvent('whatsapp:intake', 'warn', 'store_confirm_unauthorized', {
          waId: message.waId,
          interactiveId: message.interactiveId,
        })
        return { ok: false, reply, error: 'store_confirm_unauthorized' }
      }

      if (resolved.outcome === 'ambiguous') {
        const reply = await craftIntakeReply(
          formatAwaitingConfirmChoice(resolved.tickets),
          'intake_non_issue_ack',
        )
        await sendReply(supabase, message, country, reply, null, options, session)
        return { ok: true, reply, state: session.state }
      }

      if (resolved.outcome === 'unavailable') {
        const reply = await craftIntakeReply(
          'לא הצלחנו לאמת את התקלה כרגע. נסו שוב בעוד רגע או פנו לארי — לא נפתח דיווח חדש.',
          'intake_generic_error',
        )
        await sendReply(supabase, message, country, reply, null, options, session)
        return { ok: false, reply, error: 'store_confirm_unavailable' }
      }

      if (resolved.outcome === 'ok') {
        const ticketId = resolved.ticketId
        try {
          if (wantsReject) {
            await rejectStoreFix({
              ticketId,
              actorLabel: `wa:${message.waId}`,
              reason: spoken || 'לא נפתר',
            })
            const reply = await craftIntakeReply(
              STORE_REJECT_THANKS,
              'intake_follow_up',
            )
            await sendReply(
              supabase,
              message,
              country,
              reply,
              ticketId,
              options,
              session,
            )
            logEvent('whatsapp:intake', 'info', 'store_reject_via_wa', {
              ticketId,
              waId: message.waId,
              viaButton: Boolean(rejectButtonId),
            })
            return {
              ok: true,
              reply,
              ticketId,
              state: session.state,
            }
          }

          await confirmStoreFix({
            ticketId,
            actorLabel: `wa:${message.waId}`,
          })
          const engagement = await lockedEngagementFor(ticketId).catch(() => null)
          let professionalId = engagement?.professionalId ?? null
          if (!professionalId && engagement?.professionalPhone) {
            const { professionals } = await listProfessionals({ limit: 100 })
            const phoneDigits = normalizePhoneDigits(engagement.professionalPhone)
            const match = professionals.find(
              (p) =>
                p.phone &&
                normalizePhoneDigits(p.phone) === phoneDigits,
            )
            professionalId = match?.id ?? null
          }
          await updateSession(supabase, session, {
            state: 'awaiting_pro_rating',
            active_ticket_id: ticketId,
            draft_payload: {
              ratingTicketId: ticketId,
              ratingProfessionalId: professionalId,
            },
          })
          const reply = await craftIntakeReply(
            STORE_RATE_PRO_PROMPT,
            'intake_non_issue_ack',
          )
          await sendReply(
            supabase,
            message,
            country,
            reply,
            ticketId,
            options,
            session,
          )
          logEvent('whatsapp:intake', 'info', 'store_confirm_via_wa', {
            ticketId,
            waId: message.waId,
            viaButton: Boolean(confirmButtonId),
            awaitingProRating: true,
            professionalId,
          })
          return {
            ok: true,
            reply,
            ticketId,
            state: 'awaiting_pro_rating',
          }
        } catch (err) {
          logEvent('whatsapp:intake', 'warn', 'store_confirm_via_wa_failed', {
            ticketId,
            error: err instanceof Error ? err.message : String(err),
            mode: wantsReject ? 'reject' : 'confirm',
          })
          const reply = await craftIntakeReply(
            err instanceof Error
              ? err.message
              : 'לא הצלחנו לעדכן את התקלה כרגע. נסו שוב או פנו לארי.',
            'intake_generic_error',
          )
          await sendReply(
            supabase,
            message,
            country,
            reply,
            ticketId,
            options,
            session,
          )
          return {
            ok: false,
            reply,
            ticketId,
            error: wantsReject ? 'store_reject_failed' : 'store_confirm_failed',
          }
        }
      }

      // Explicit confirm/reject with nothing awaiting — don't open a ticket.
      if (
        confirmButtonId ||
        rejectButtonId ||
        isStoreConfirmReply(spoken) ||
        isStoreRejectReply(spoken)
      ) {
        const reply = await craftIntakeReply(
          wantsReject
            ? 'אין כרגע תקלה בסטטוס «נפתרה» לדיווח שלא נפתר. אם יש תקלה חדשה — שלחו STORE_ וקוד החנות.'
            : 'אין כרגע תקלה שממתינה לאישור תיקון מהחנות. אם יש תקלה חדשה — שלחו STORE_ וקוד החנות.',
          'intake_non_issue_ack',
        )
        await sendReply(supabase, message, country, reply, null, options, session)
        return { ok: true, reply, state: session.state }
      }
    }

    if (spoken && isStatusQuestion(spoken)) {
      const mine = await listOpenTicketsForReporter(supabase, message.waId)
      const manager = await resolveManagerStoreByPhone(message.waId)
      const reply = await craftIntakeReply(
        statusReply(mine, { knownManager: Boolean(manager) }),
        'intake_status',
      )
      await sendReply(
        supabase,
        message,
        country,
        reply,
        null,
        options,
        session,
      )
      return { ok: true, reply, state: session.state }
    }

    if (
      session.state === 'done' &&
      session.active_ticket_id &&
      spoken &&
      /^(עדכון|המשך|בנוסף)\b/.test(spoken)
    ) {
      const ticketId = session.active_ticket_id
      const addition = spoken.replace(/^(עדכון|המשך|בנוסף)\b[:\s-]*/i, '').trim()
      try {
        memAddMessage(ticketId, {
          channel: 'whatsapp',
          direction: 'inbound',
          body: spoken,
          wa_message_id: message.messageId,
        })
      } catch {
        // Ticket may live only in Supabase; the reply still confirms receipt.
      }
      // Keep SoT description in sync so Ari's assistant / desk read the update —
      // never opens a duplicate ticket or restarts booking flows.
      if (addition) {
        try {
          const { getById, updateDescription } = await import(
            '@/modules/tickets/service'
          )
          const current = await getById(ticketId)
          if (current && !['closed', 'cancelled'].includes(current.status)) {
            const merged = [current.description?.trim(), addition]
              .filter(Boolean)
              .join('\n')
            if (merged && merged !== current.description) {
              await updateDescription(ticketId, merged, null)
            }
          }
        } catch {
          /* message already attached; description sync is best-effort */
        }
      }
      const reply = await craftIntakeReply(
        'ההודעה צורפה לפנייה הקיימת. היא נקלטת, ועדיין לא מהווה אישור של ארי.',
        'intake_follow_up',
      )
      await sendReply(
        supabase,
        message,
        country,
        reply,
        ticketId,
        options,
        session,
      )
      return { ok: true, reply, ticketId, state: 'done' }
    }

    const desk = await routeInboundToDesk({
      text: spoken ?? null,
      mediaKind: message.mediaKind,
      fileName: message.fileName,
      mediaUrl: message.mediaUrl,
      waId: message.waId,
      sessionStore: session.store_id
        ? {
            id: session.store_id,
            code: session.store_code || lookupStore(session.store_code)?.code || '',
            name: lookupStore(session.store_code)?.name || session.store_code || '',
          }
        : lookupStore(session.store_code),
      dryRun: options?.skipOutboundGraph === true,
    })
    if (desk) {
      // Keep the approval sentence exact. A rewrite must not say the money was approved.
      await sendReply(supabase, message, country, desk.reply, null, options, session)
      return {
        ok: true,
        reply: desk.reply,
        storeReply: desk.storeReply,
        state: session.state,
      }
    }

    const storeCodeFromText = storeCodeHint
    let source = inferSourceFromText(spoken, message.sourceHint)

    // Photo (or other media) right after a ticket was opened → attach to that ticket.
    if (
      session.state === 'done' &&
      session.active_ticket_id &&
      message.mediaUrl &&
      !storeCodeFromText
    ) {
      return await attachMediaToActiveTicket({
        supabase,
        session,
        message,
        country,
        options,
      })
    }

    // After a ticket: thanks / OK / short ack must not reopen intake or create a ticket.
    if (
      session.state === 'done' &&
      text &&
      isNonIssueAck(text) &&
      !storeCodeFromText &&
      !message.mediaUrl
    ) {
      logEvent('whatsapp:intake', 'info', 'non_issue_ack_skip', {
        waId: message.waId,
        textPreview: text.slice(0, 40),
      })
      const reply = await craftIntakeReply(
        copyForInbound(text, country).copy.nonIssueAck,
        'intake_non_issue_ack',
      )
      await sendReply(supabase, message, country, reply, null, options, session)
      return { ok: true, reply, state: 'done' }
    }

    // Explicit new STORE_ after a completed ticket → start a fresh intake.
    if (session.state === 'done' && storeCodeFromText) {
      await updateSession(supabase, session, {
        store_id: null,
        store_code: null,
        state: 'awaiting_store',
        pending_description: null,
        draft_payload: null,
        active_ticket_id: null,
        pending_media_url: null,
        pending_media_kind: null,
        clarification_count: 0,
      })
      session = {
        ...session,
        store_id: null,
        store_code: null,
        state: 'awaiting_store',
        pending_description: null,
        draft_payload: null,
        active_ticket_id: null,
        pending_media_url: null,
        pending_media_kind: null,
        clarification_count: 0,
      }
    }

    // A finished report keeps the store only for that store's manager.
    if (
      session.state === 'done' &&
      session.store_id &&
      session.store_code &&
      text &&
      !storeCodeFromText &&
      !message.mediaUrl
    ) {
      const manager = await resolveManagerStoreByPhone(message.waId)
      const sameStore =
        manager != null &&
        canonicalStoreCode(manager.code) === canonicalStoreCode(session.store_code)
      if (!sameStore) {
        await updateSession(supabase, session, {
          store_id: null,
          store_code: null,
          state: 'awaiting_store',
          active_ticket_id: null,
          pending_description: null,
          draft_payload: null,
          pending_media_url: null,
          pending_media_kind: null,
          clarification_count: 0,
        })
        const reply = await craftIntakeReply(
          copyForInbound(text, country).copy.askStore,
          'intake_ask_store',
        )
        await sendReply(supabase, message, country, reply, null, options, session)
        return { ok: true, reply, state: 'awaiting_store' as const }
      }
      const managerName = manager.managerName.trim() || null
      await updateSession(supabase, session, {
        state: 'awaiting_description',
        active_ticket_id: null,
        pending_description: null,
        draft_payload: null,
        pending_media_url: null,
        pending_media_kind: null,
        clarification_count: 0,
        ...(managerName && !session.customer_name
          ? { customer_name: managerName }
          : {}),
      })
      session = {
        ...session,
        state: 'awaiting_description',
        active_ticket_id: null,
        pending_description: null,
        draft_payload: null,
        pending_media_url: null,
        pending_media_kind: null,
        clarification_count: 0,
        customer_name: session.customer_name || managerName,
      }
    }

    // A store manager's phone is the only number that skips the store question.
    if ((!session.store_id || session.state === 'awaiting_store') && !storeCodeFromText) {
      const manager = await resolveManagerStoreByPhone(message.waId)
      const byPhone = manager
        ? await resolveStoreByCode(supabase, country.id, manager.code)
        : null
      if (byPhone) {
        const managerName = manager?.managerName.trim() || null
        await updateSession(supabase, session, {
          store_id: byPhone.id,
          store_code: byPhone.code,
          state: 'awaiting_description',
          ...(managerName && !session.customer_name
            ? { customer_name: managerName }
            : {}),
        })
        session = {
          ...session,
          store_id: byPhone.id,
          store_code: byPhone.code,
          state: 'awaiting_description',
          customer_name: session.customer_name || managerName,
        }
        if (!text && !message.mediaUrl && !session.pending_media_url) {
          const reply = await craftIntakeReply(
            copyForInbound(text, country).copy.askDescription(
              byPhone.name,
              manager?.managerName,
            ),
            'intake_ask_description',
          )
          await sendReply(supabase, message, country, reply, null, options, session)
          return { ok: true, reply, state: 'awaiting_description' }
        }
      }
    }

    if (storeCodeFromText) {
      const store = await resolveStoreByCode(
        supabase,
        country.id,
        storeCodeFromText,
      )
      if (!store) {
        // Keep any photo that arrived with a bad store code.
        if (message.mediaUrl) {
          session = await stashInboundMedia(supabase, session, message)
        }
        const reply = await craftIntakeReply(
          copyForInbound(text, country).copy.storeNotFound(storeCodeFromText),
          'intake_store_not_found',
        )
        await sendReply(supabase, message, country, reply, null, options, session)
        return { ok: true, reply, state: session.state }
      }

      await updateSession(supabase, session, {
        store_id: store.id,
        store_code: store.code,
        state: 'awaiting_description',
      })
      session = {
        ...session,
        store_id: store.id,
        store_code: store.code,
        state: 'awaiting_description',
      }
      await linkStorePhone(supabase, country, message.waId, store)

      // Identity-only STORE_ keeps any stashed photo and asks for description.
      // Media on *this* message (photo+store together) can proceed immediately.
      if (isIdentityOnly(text, store.code) && !message.mediaUrl) {
        const asManager = await resolveManagerStoreByPhone(message.waId)
        const managerName =
          asManager &&
          canonicalStoreCode(asManager.code) === canonicalStoreCode(store.code) &&
          asManager.managerName.trim()
            ? asManager.managerName
            : await managerNameForStoreCode(store.code)
        const reply = await craftIntakeReply(
          copyForInbound(text, country).copy.askDescription(store.name, managerName),
          'intake_ask_description',
        )
        await sendReply(supabase, message, country, reply, null, options, session)
        return { ok: true, reply, state: 'awaiting_description' }
      }

      const description =
        text && !isIdentityOnly(text, store.code)
          ? text.replace(/\bSTORE[_\s-]?\d{1,6}\b/i, '').trim() || text
          : text || ''
      const hasMedia =
        Boolean(message.mediaUrl) || Boolean(session.pending_media_url)
      if (description || hasMedia) {
        return await analyzeAndFinalize({
          supabase,
          session,
          store,
          description: description || 'תמונה מצורפת',
          message,
          source,
          country,
          options,
        })
      }
    }

    if (session.state === 'awaiting_store' || !session.store_id) {
      // Bamakor pattern: photo before store → stash Meta media id, ask for store.
      if (message.mediaUrl) {
        session = await stashInboundMedia(supabase, session, message)
        logEvent('whatsapp:intake', 'info', 'media_stashed_awaiting_store', {
          waId: message.waId,
          mediaKind: message.mediaKind,
        })
      }
      const reply = await craftIntakeReply(
        copyForInbound(text, country).copy.askStore,
        'intake_ask_store',
      )
      await sendReply(supabase, message, country, reply, null, options, session)
      return { ok: true, reply, state: 'awaiting_store' }
    }

    const store = await resolveStoreByCode(
      supabase,
      country.id,
      session.store_code || '',
    )
    if (!store) {
      if (message.mediaUrl) {
        session = await stashInboundMedia(supabase, session, message)
      }
      await updateSession(supabase, session, {
        store_id: null,
        store_code: null,
        state: 'awaiting_store',
      })
      const reply = await craftIntakeReply(
        copyForInbound(text, country).copy.askStore,
        'intake_ask_store',
      )
      await sendReply(supabase, message, country, reply, null, options, session)
      return { ok: true, reply, state: 'awaiting_store' }
    }

    // Clarification follow-up: merge answer with pending description
    if (session.state === 'awaiting_clarification') {
      if (message.mediaUrl) {
        session = await stashInboundMedia(supabase, session, message)
      }
      const prior = session.pending_description || ''
      const answer = text || ''
      const combined = [prior, answer].filter(Boolean).join('\n').trim()
      const hasMedia =
        Boolean(message.mediaUrl) || Boolean(session.pending_media_url)
      if (!combined && !hasMedia) {
        const { copy: clarifyCopy } = copyForInbound(prior || text, country)
        const q =
          (session.draft_payload?.clarificationQuestion as string) ||
          clarifyCopy.needDescription
        const reply = await craftIntakeReply(q, 'intake_need_description')
        await sendReply(supabase, message, country, reply, null, options, session)
        return { ok: true, reply, state: 'awaiting_clarification' }
      }
      return await analyzeAndFinalize({
        supabase,
        session,
        store,
        description: combined || 'תמונה מצורפת',
        message,
        source,
        country,
        options,
        forceCreate: session.clarification_count >= 2,
      })
    }

    if (!text && !message.mediaUrl && !session.pending_media_url) {
      const reply = await craftIntakeReply(
        copyForInbound(session.pending_description, country).copy.needDescription,
        'intake_need_description',
      )
      await sendReply(supabase, message, country, reply, null, options, session)
      return { ok: true, reply, state: 'awaiting_description' }
    }

    source =
      message.sourceHint === 'qr_whatsapp' ||
      message.sourceHint === 'nfc_whatsapp' ||
      message.sourceHint === 'whatsapp' ||
      message.sourceHint === 'demo'
        ? message.sourceHint
        : session.store_code && source === 'whatsapp'
          ? 'whatsapp'
          : source

    return await analyzeAndFinalize({
      supabase,
      session,
      store,
      description: text || 'תמונה מצורפת',
      message,
      source,
      country,
      options,
    })
  } catch (e) {
    console.error('[whatsapp] intake error', e)
    logEvent('whatsapp:intake', 'error', 'intake_error', {
      error: e instanceof Error ? e.message : 'unknown',
      waId: message.waId,
      messageId: message.messageId,
    })
    const reply = await craftIntakeReply(
      copyForInbound(message.text).copy.genericError,
      'intake_generic_error',
    )
    // Always try to tell the reporter something went wrong — previously this
    // path built a reply and returned without sending, so WhatsApp stayed silent.
    try {
      await sendWhatsAppText({
        toWaId: message.waId,
        text: reply,
        phoneNumberId:
          message.phoneNumberId ||
          process.env.WHATSAPP_PHONE_NUMBER_ID ||
          null,
        forceDryRun: options?.skipOutboundGraph === true,
        purpose: 'intake_reply',
      })
    } catch (sendErr) {
      logEvent('whatsapp:intake', 'error', 'error_reply_send_failed', {
        error: sendErr instanceof Error ? sendErr.message : 'unknown',
        waId: message.waId,
      })
    }
    return {
      ok: false,
      reply,
      error: e instanceof Error ? e.message : 'intake_error',
    }
  }
}

async function finalizeSpokenFaults(params: {
  supabase: SupabaseClient | null
  session: SessionRow
  store: StoreRow
  parts: string[]
  message: InboundMessage
  source: TicketSource
  country: CountryRow
  options?: { skipOutboundGraph?: boolean }
}): Promise<IntakeResult> {
  const { supabase, session, store, parts, message, source, country, options } = params
  const lines: string[] = []
  let lastId = ''
  let lastNumber = ''

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] ?? ''
    const decision = await runIntakeAgent({
      text: part,
      storeName: store.name,
      storeCode: store.code,
      hasMedia: index === 0 && Boolean(message.mediaUrl),
    })
    const created = await createTicketFromIntake({
      store,
      country,
      description: part,
      decision,
      mediaUrl: index === 0 ? message.mediaUrl : null,
      mediaKind: index === 0 ? message.mediaKind : null,
      waId: message.waId,
      messageId: index === 0 ? message.messageId : `${message.messageId}:${index}`,
      source,
      inboundText: part,
      useMemory: !supabase,
    })
    lines.push(decision.summary || part)
    lastId = created.ticketId
    lastNumber = created.displayNumber
  }

  await updateSession(supabase, session, {
    state: 'done',
    pending_description: null,
    draft_payload: null,
    active_ticket_id: lastId,
    pending_media_url: null,
    pending_media_kind: null,
    clarification_count: 0,
  })
  await linkStorePhone(supabase, country, message.waId, store)

  const { copy: manyCopy } = copyForInbound(parts.join('\n'), country)
  const reply = manyCopy.openedManyFaults(lines)
  await sendReply(supabase, message, country, reply, lastId, options, session)
  return {
    ok: true,
    reply,
    ticketId: lastId,
    displayNumber: lastNumber,
    state: 'done',
  }
}

async function analyzeAndFinalize(params: {
  supabase: SupabaseClient | null
  session: SessionRow
  store: StoreRow
  description: string
  message: InboundMessage
  source: TicketSource
  country: CountryRow
  options?: { skipOutboundGraph?: boolean }
  forceCreate?: boolean
}): Promise<IntakeResult> {
  const {
    supabase,
    session,
    store,
    description,
    message,
    source,
    country,
    options,
    forceCreate,
  } = params

  const claimed = !forceCreate ? parseStorePerson(description) : null
  if (claimed) {
    const listed = await listProfessionals({ limit: 200 }).catch(() => ({
      professionals: [],
    }))
    const existing = listed.professionals.find((person) => {
      const saved = (person.phone ?? '').replace(/\D/g, '')
      return saved.endsWith(claimed.phone.slice(-9))
    })
    await upsertProfessional({
      full_name: claimed.name,
      phone: claimed.phone,
      trade: claimed.trade,
      notes: mergeStorePersonNote(existing?.notes ?? null, store.code, claimed.category),
      source: 'manual',
    }).catch(() => null)
    const reply = `רשמתי את ${claimed.name} ל${claimed.trade} במאגר אנשי המקצוע. כשיש תקלה אשלח לו SMS, וארי לא צריך לתאם.`
    await updateSession(supabase, session, {
      state: 'done',
      pending_description: null,
      clarification_count: 0,
    })
    await sendReply(supabase, message, country, reply, null, options, session)
    return { ok: true, reply, state: 'done' }
  }

  // HARD proof gate — never open a ticket without photo/video proof.
  if (!hasProofMedia(message, session)) {
    let nextSession = session
    if (message.mediaUrl) {
      // Stash non-proof media (voice/document) so Ari can still see it later;
      // still do not open a ticket.
      nextSession = await stashInboundMedia(supabase, session, message)
    }
    const pending =
      description.trim() || nextSession.pending_description || null
    await updateSession(supabase, nextSession, {
      state: 'awaiting_description',
      pending_description: pending,
    })
    const reply = await craftIntakeReply(
      copyForInbound(description || message.text || '', country).copy
        .needProofMedia,
      'intake_need_proof_media',
    )
    await sendReply(supabase, message, country, reply, null, options, {
      ...nextSession,
      state: 'awaiting_description',
      pending_description: pending,
    })
    logEvent('whatsapp:intake', 'info', 'proof_gate_blocked', {
      waId: message.waId,
      mediaKind: message.mediaKind ?? session.pending_media_kind,
    })
    return { ok: true, reply, state: 'awaiting_description' }
  }

  if (message.mediaKind === 'audio' && !forceCreate) {
    const parts = splitSpokenFaults(description)
    if (parts.length > 1) {
      return finalizeSpokenFaults({ ...params, parts })
    }
  }

  // Defense: never open a ticket from gratitude / short ack alone.
  // Keep pending media — a photo waiting for description is not "thanks".
  if (
    !forceCreate &&
    isNonIssueAck(description) &&
    !message.mediaUrl &&
    !session.pending_media_url
  ) {
    logEvent('whatsapp:intake', 'info', 'non_issue_ack_skip_finalize', {
      waId: message.waId,
      textPreview: description.slice(0, 40),
    })
    await updateSession(supabase, session, {
      state: 'done',
      pending_description: null,
      draft_payload: null,
      clarification_count: 0,
    })
    const reply = await craftIntakeReply(
      copyForInbound(description, country).copy.nonIssueAck,
      'intake_non_issue_ack',
    )
    await sendReply(supabase, message, country, reply, null, options, {
      ...session,
      state: 'done',
    })
    return { ok: true, reply, state: 'done' }
  }

  const decision = await runIntakeAgent({
    text: description,
    storeName: store.name,
    storeCode: store.code,
    hasMedia: Boolean(message.mediaUrl || session.pending_media_url),
  })

  const canClarify =
    !forceCreate &&
    decision.needsClarification &&
    Boolean(decision.clarificationQuestion) &&
    session.clarification_count < 2

  if (
    decision.needsClarification &&
    (forceCreate || session.clarification_count >= 2)
  ) {
    const until = humanPauseUntilIso()
    await updateSession(supabase, session, {
      human_takeover: true,
      human_takeover_until: until,
    })
    const { lang: handoffLang } = copyForInbound(description, country)
    const reply = await craftIntakeReply(
      handoffReply(handoffLang),
      'intake_human_handoff',
    )
    await sendReply(supabase, message, country, reply, null, options, session)
    return { ok: true, reply, state: session.state }
  }

  if (canClarify) {
    // Keep photo across clarification turns (Bamakor pending_whatsapp_media pattern).
    let nextSession = session
    if (message.mediaUrl) {
      nextSession = await stashInboundMedia(supabase, session, message)
    }
    const nextCount = nextSession.clarification_count + 1
    await updateSession(supabase, nextSession, {
      state: 'awaiting_clarification',
      pending_description: description,
      clarification_count: nextCount,
      draft_payload: {
        summary: decision.summary,
        category: decision.category,
        priority: decision.priority,
        clarificationQuestion: decision.clarificationQuestion,
        provider: decision.provider,
      },
    })
    const reply = decision.clarificationQuestion!
    await sendReply(supabase, message, country, reply, null, options, {
      ...nextSession,
      clarification_count: nextCount,
      state: 'awaiting_clarification',
    })
    return { ok: true, reply, state: 'awaiting_clarification' }
  }

  return finalizeTicket({
    supabase,
    session,
    store,
    description,
    decision,
    message,
    source,
    country,
    options,
  })
}

async function finalizeTicket(params: {
  supabase: SupabaseClient | null
  session: SessionRow
  store: StoreRow
  description: string
  decision: IntakeDecision
  message: InboundMessage
  source: TicketSource
  country: CountryRow
  options?: { skipOutboundGraph?: boolean }
}): Promise<IntakeResult> {
  const {
    supabase,
    session,
    store,
    description,
    decision,
    message,
    source,
    country,
    options,
  } = params

  const { lang, copy } = copyForInbound(
    message.text || description,
    country,
  )
  const dup = await findPossibleDuplicateTicket({
    supabase,
    storeId: store.id,
    summary: decision.summary || description,
    category: decision.category,
  })
  const duplicateHint = dup
    ? copy.duplicateHint(dup.displayNumber || '')
    : decision.possibleDuplicateHint

  const effective = resolveEffectiveMedia(message, session)
  if (!isProofMediaKind(effective.mediaKind) || !effective.mediaUrl) {
    // Defense in depth — analyzeAndFinalize already gates; never create without proof.
    const reply = await craftIntakeReply(copy.needProofMedia, 'intake_need_proof_media')
    await sendReply(supabase, message, country, reply, null, options, session)
    return { ok: true, reply, state: session.state }
  }

  const { ticketId, displayNumber, mediaFailed } = await createTicketFromIntake({
    store,
    country,
    description,
    decision,
    mediaUrl: effective.mediaUrl,
    mediaKind: effective.mediaKind,
    waId: message.waId,
    messageId: message.messageId,
    source,
    inboundText: message.text,
    useMemory: !supabase,
    language: lang,
  })

  await updateSession(supabase, session, {
    state: 'done',
    pending_description: null,
    draft_payload: null,
    active_ticket_id: ticketId,
    pending_media_url: null,
    pending_media_kind: null,
    clarification_count: 0,
  })

  await linkStorePhone(supabase, country, message.waId, store)

  let reply = await craftIntakeReply(
    copy.confirmedIntake({
      displayNumber,
      storeName: store.name,
      summary: decision.asset
        ? `${decision.asset} — ${decision.summary}`
        : decision.summary,
      priority: decision.priority,
      duplicateHint,
    }),
    'intake_confirmed',
  )
  if (message.mediaKind === 'audio' || effective.mediaKind === 'audio') {
    reply = `${copy.openedVoiceFault(decision.summary)}\n${reply}`
  }
  if (mediaFailed) {
    reply = `${reply}\n\n${await craftIntakeReply(copy.mediaNotSaved, 'intake_media_not_saved')}`
  }
  await sendReply(supabase, message, country, reply, ticketId, options, session)

  logEvent('whatsapp:intake', 'info', 'ticket_created', {
    ticketId,
    displayNumber,
    category: decision.category,
    priority: decision.priority,
    provider: decision.provider,
    mediaAttached: Boolean(effective.mediaUrl) && !mediaFailed,
    mediaFromStash: Boolean(!message.mediaUrl && session.pending_media_url),
  })

  return {
    ok: true,
    reply,
    ticketId,
    displayNumber,
    state: 'done',
  }
}

async function craftIntakeReply(
  baseText: string,
  situation: WhatsAppAiSituation,
): Promise<string> {
  return enhanceWhatsAppMessage(baseText, { situation })
}

async function sendReply(
  supabase: SupabaseClient | null,
  message: InboundMessage,
  country: CountryRow,
  reply: string,
  ticketId: string | null,
  options?: { skipOutboundGraph?: boolean },
  session?: SessionRow | null,
) {
  // Real Graph send whenever we have a DB session (supabase) OR production token.
  // Previously `!supabase` forced dry-run and silently dropped live replies.
  const forceDryRun = options?.skipOutboundGraph === true
  const result = await sendWhatsAppText({
    toWaId: message.waId,
    text: reply,
    phoneNumberId: resolveWhatsAppPhoneNumberId(
      message.phoneNumberId || country.whatsapp_phone_number_id,
    ),
    ticketId,
    supabase: ticketId && supabase ? supabase : undefined,
    forceDryRun,
    purpose: 'intake_reply',
  })
  if (!result.ok || result.dryRun) {
    logEvent('whatsapp:send', result.ok ? 'warn' : 'error', 'outbound_result', {
      ok: result.ok,
      dryRun: result.dryRun,
      error: result.error ?? null,
      to: message.waId,
      phoneNumberId: result.phoneNumberId ?? null,
    })
    console.warn(
      '[whatsapp:send] outbound_result',
      JSON.stringify({
        ok: result.ok,
        dryRun: result.dryRun,
        error: result.error ?? null,
        to: message.waId,
      }),
    )
  } else {
    logEvent('whatsapp:send', 'info', 'outbound_ok', {
      to: message.waId,
      waMessageId: result.waMessageId,
    })
    console.info(
      '[whatsapp:send] outbound_ok',
      JSON.stringify({ to: message.waId, waMessageId: result.waMessageId }),
    )
  }
  await logWhatsAppMessage({
    supabase,
    country,
    session: session ?? null,
    waId: message.waId,
    direction: 'outbound',
    body: reply,
    metaMessageId: result.waMessageId,
    ticketId,
  })
}

/** Demo / simulator entry — same intake, dry-run outbound Graph. */
export async function processDemoInbound(input: {
  waId: string
  text?: string | null
  storeCode?: string | null
  mediaUrl?: string | null
  source?: TicketSource | null
  messageId?: string | null
}): Promise<IntakeResult> {
  const storePrefill =
    input.storeCode && !input.text
      ? `STORE_${input.storeCode}`
      : input.storeCode && input.text && !parseStoreCodeFromText(input.text)
        ? `STORE_${input.storeCode}\n${input.text}`
        : input.text || (input.storeCode ? `STORE_${input.storeCode}` : null)

  const message: InboundMessage = {
    messageId:
      input.messageId ||
      `demo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    waId: input.waId.replace(/\D/g, '') || input.waId,
    phoneNumberId:
      process.env.NEXT_PUBLIC_WA_PHONE_NUMBER_ID ||
      process.env.WHATSAPP_PHONE_NUMBER_ID ||
      'wa_phone_il_demo',
    text: storePrefill,
    mediaUrl: input.mediaUrl || null,
    mediaKind: input.mediaUrl ? 'image' : null,
    timestamp: String(Math.floor(Date.now() / 1000)),
    sourceHint: input.source || (input.storeCode ? 'qr_whatsapp' : 'demo'),
  }

  return processInboundMessage(message, { skipOutboundGraph: true })
}
