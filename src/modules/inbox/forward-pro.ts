import type { Actor } from '@/lib/auth/types'
import { AuthError, actorHasHqAccess } from '@/lib/auth/types'
import {
  MEM_COUNTRY_ID,
  memGet,
  memListProfessionals,
  supabaseReady,
} from '@/lib/data/memory-store'
import { normalizePhoneDigits } from '@/lib/phone'
import { getProfessional } from '@/modules/professionals/service'
import { getById } from '@/modules/tickets/service'
import {
  fetchTicketAttachments,
  mergeEvidence,
} from '@/modules/tickets/attachments'
import { lockEngagement } from '@/modules/engagements/service'
import { logEvent } from '@/lib/logging'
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

export type ForwardTicketPackResult = {
  sessionWaId: string
  created: boolean
  dryRun: boolean
  sends: Array<{ kind: string; ok: boolean; dryRun: boolean }>
  summaryPreview: string
  engagementId: string | null
  engagementLocked: boolean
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

async function tryLockEngagement(input: {
  actor: Actor
  ticketId: string
  professionalId: string
  professionalName: string
  professionalPhone: string
  trade: string | null
  category: string | null
}): Promise<{ engagementId: string | null; engagementLocked: boolean }> {
  try {
    const engagement = await lockEngagement({
      ticketId: input.ticketId,
      professionalId: input.professionalId,
      professionalName: input.professionalName,
      professionalPhone: input.professionalPhone,
      approvedBy: input.actor.id,
      approvedAmount: 0,
      scope: input.trade ?? input.category,
    })
    return { engagementId: engagement.id, engagementLocked: true }
  } catch (err) {
    logEvent('inbox:forward_pro', 'warn', 'engagement_lock_skipped', {
      ticketId: input.ticketId,
      professionalId: input.professionalId,
      error: err instanceof Error ? err.message : String(err),
    })
    return { engagementId: null, engagementLocked: false }
  }
}

/**
 * Ari shares a ticket pack (summary + media) with a book professional
 * on a pro_coord thread. Outside the 24h window: template + hold until «אשר קבלה».
 * Locks engagement when possible. Default dry-run unless MEDIA_LIVE=1.
 */
export async function forwardTicketPackToProfessional(input: {
  actor: Actor
  ticketId: string
  professionalId: string
  forceDryRun?: boolean
}): Promise<ForwardTicketPackResult> {
  if (!actorHasHqAccess(input.actor)) {
    throw new AuthError('אין הרשאה לשיתוף תקלה עם מקצוען', 403)
  }

  const ticket = await getById(input.ticketId)
  if (!ticket) throw new Error('התקלה לא נמצאה')

  const { professional } = await getProfessional(input.professionalId)
  const memPro =
    professional ??
    memListProfessionals({ activeOnly: false }).find(
      (p) => p.id === input.professionalId,
    )
  if (!memPro?.phone) {
    throw new Error('למקצוען אין מספר טלפון במאגר')
  }

  const waId = normalizePhoneDigits(memPro.phone)
  if (!waId) throw new Error('מספר מקצוען לא תקין')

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

  const storeLabel =
    ticket.stores?.name ||
    ticket.stores?.code ||
    ticket.store_id ||
    'סניף'
  const summary = [
    `תקלה ${ticket.display_number || ticket.number || ticket.id}`,
    `סניף: ${storeLabel}`,
    `תיאור: ${(ticket.description || ticket.title || '').trim().slice(0, 500)}`,
    memPro.full_name ? `עבור: ${memPro.full_name}` : null,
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
    displayName: memPro.full_name,
    linkedProfessionalId: memPro.id,
    pack,
  })

  const lock = await tryLockEngagement({
    actor: input.actor,
    ticketId: ticket.id,
    professionalId: memPro.id,
    professionalName: memPro.full_name,
    professionalPhone: memPro.phone || waId,
    trade: memPro.trade ?? null,
    category: ticket.category ?? null,
  })

  const windowOpen = await careWindowOpenForWaId(waId)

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
      sends: [{ kind: 'template', ok: invite.ok, dryRun: invite.dryRun }],
      summaryPreview: summary,
      engagementId: lock.engagementId,
      engagementLocked: lock.engagementLocked,
      awaitingApproval: true,
    }
  }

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
      sends: [{ kind: 'template', ok: invite.ok, dryRun: invite.dryRun }],
      summaryPreview: summary,
      engagementId: lock.engagementId,
      engagementLocked: lock.engagementLocked,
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
    engagementId: lock.engagementId,
    engagementLocked: lock.engagementLocked,
    awaitingApproval: false,
  }
}
