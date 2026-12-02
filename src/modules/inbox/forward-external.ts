import type { Actor } from '@/lib/auth/types'
import { AuthError, actorHasHqAccess } from '@/lib/auth/types'
import {
  MEM_COUNTRY_ID,
  memGet,
  supabaseReady,
} from '@/lib/data/memory-store'
import { normalizePhoneDigits } from '@/lib/phone'
import { getById } from '@/modules/tickets/service'
import {
  fetchTicketAttachments,
  mergeEvidence,
} from '@/modules/tickets/attachments'
import { canAccessInboxSession } from './authorization'
import {
  careWindowOpenForWaId,
  holdProSharePack,
  sendProShareInviteTemplate,
  sendProSharePackLive,
  type PendingShareMedia,
  type PendingSharePack,
} from './pro-share'
import type { OutboundMediaKind } from '@/modules/whatsapp/send'

export type ForwardExternalResult = {
  sessionWaId: string
  created: boolean
  dryRun: boolean
  sends: Array<{ kind: string; ok: boolean; dryRun: boolean }>
  summaryPreview: string
  engagementLocked: false
  /** True when Meta care window was closed — template sent, pack held. */
  awaitingApproval: boolean
}

function mediaKindFromEvidence(
  kind: string | null | undefined,
): OutboundMediaKind | null {
  if (kind === 'image' || kind === 'video' || kind === 'document') return kind
  if (kind === 'audio') return null
  return 'image'
}

/**
 * Share ticket pack with an external phone (not Midrag book).
 * Opens pro_coord; does NOT lock engagement.
 *
 * Outside the 24h care window: send maintainos_pro_share template and hold
 * summary+media until the pro taps «אשר קבלה».
 */
export async function forwardTicketPackToExternalPhone(input: {
  actor: Actor
  ticketId: string
  phone: string
  name?: string | null
  forceDryRun?: boolean
}): Promise<ForwardExternalResult> {
  if (!actorHasHqAccess(input.actor)) {
    throw new AuthError('אין הרשאה לשיתוף תקלה למספר חיצוני', 403)
  }

  const ticket = await getById(input.ticketId)
  if (!ticket) throw new Error('התקלה לא נמצאה')

  const waId = normalizePhoneDigits(input.phone)
  if (!waId || waId.length < 9) throw new Error('מספר טלפון לא תקין')

  if (
    !canAccessInboxSession(input.actor, {
      store_id: ticket.store_id,
      country_id: ticket.country_id ?? MEM_COUNTRY_ID,
      region_id: ticket.region_id ?? null,
      organization_id: ticket.organization_id ?? null,
    })
  ) {
    throw new AuthError('אין הרשאה לתקלה זו', 403)
  }

  const forceDryRun =
    input.forceDryRun !== false &&
    process.env.MAINTAINOS_WA_OUTBOUND_MEDIA_LIVE !== '1'

  const displayName = input.name?.trim() || null
  const storeLabel =
    ticket.stores?.name ||
    ticket.stores?.code ||
    ticket.store_id ||
    'סניף'
  const summary = [
    `תקלה ${ticket.display_number || ticket.number || ticket.id}`,
    `סניף: ${storeLabel}`,
    `תיאור: ${(ticket.description || ticket.title || '').trim().slice(0, 500)}`,
    displayName ? `עבור: ${displayName}` : null,
  ]
    .filter(Boolean)
    .join('\n')

  const attachments = await fetchTicketAttachments(ticket.id)
  const memTicket = memGet(ticket.id)
  const evidence = mergeEvidence(
    attachments,
    memTicket?.messages ?? ticket.messages ?? [],
  )
  const media: PendingShareMedia[] = []
  for (const item of evidence.slice(0, 8)) {
    const kind = mediaKindFromEvidence(item.kind)
    if (!kind) continue
    media.push({
      kind,
      url: item.url,
      caption: `מדיה לתקלה ${ticket.display_number || ''}`.trim(),
    })
  }

  const pack: PendingSharePack = {
    ticketId: ticket.id,
    summary,
    media,
    heldAt: new Date().toISOString(),
  }

  await holdProSharePack({
    waId,
    countryId: ticket.country_id || MEM_COUNTRY_ID,
    storeId: ticket.store_id,
    storeCode: ticket.stores?.code ?? null,
    displayName,
    pack,
  })

  const windowOpen = await careWindowOpenForWaId(waId)

  // Cold / expired window → template invite, deliver after «אשר קבלה».
  if (!windowOpen) {
    const invite = await sendProShareInviteTemplate({
      waId,
      ticketId: ticket.id,
      forceDryRun,
    })
    if (!invite.ok && !invite.dryRun) {
      throw new Error(
        invite.error ||
          'שליחת תבנית האישור לאיש המקצוע נכשלה. בדקו ש־maintainos_pro_share מאושרת ב-Meta.',
      )
    }
    void supabaseReady
    return {
      sessionWaId: waId,
      created: true,
      dryRun: forceDryRun || invite.dryRun,
      sends: [
        {
          kind: 'template',
          ok: invite.ok,
          dryRun: invite.dryRun,
        },
      ],
      summaryPreview: summary,
      engagementLocked: false,
      awaitingApproval: true,
    }
  }

  // Open window → send pack now. On hard failure, fall back to template invite
  // (pack remains held because deliver only clears on full success).
  const live = await sendProSharePackLive({
    waId,
    pack,
    forceDryRun,
  })

  if (!live.ok && !live.dryRun) {
    const invite = await sendProShareInviteTemplate({
      waId,
      ticketId: ticket.id,
      forceDryRun,
    })
    if (!invite.ok && !invite.dryRun) {
      throw new Error(
        invite.error || 'שליחת תבנית האישור לאיש המקצוע נכשלה',
      )
    }
    return {
      sessionWaId: waId,
      created: false,
      dryRun: forceDryRun || invite.dryRun,
      sends: [
        {
          kind: 'template',
          ok: invite.ok,
          dryRun: invite.dryRun,
        },
      ],
      summaryPreview: summary,
      engagementLocked: false,
      awaitingApproval: true,
    }
  }

  void supabaseReady

  return {
    sessionWaId: waId,
    created: false,
    dryRun: forceDryRun || live.dryRun,
    sends: live.sends,
    summaryPreview: summary,
    engagementLocked: false,
    awaitingApproval: false,
  }
}
