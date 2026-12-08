import { beforeEach, describe, expect, it } from 'vitest'
import {
  MEM_COUNTRY_ID,
  memGetSession,
  memListInboxMessages,
  memReset,
  memUpsertSession,
} from '@/lib/data/memory-store'
import { processInboundMessage } from '@/modules/whatsapp/intake'
import type { InboundMessage } from '@/modules/whatsapp/types'
import {
  holdProSharePack,
  parsePendingShare,
  type PendingSharePack,
} from './pro-share'

process.env.MAINTAINOS_FORCE_MEMORY = '1'
delete process.env.MAINTAINOS_WA_OUTBOUND_MEDIA_LIVE

const dry = { skipOutboundGraph: true as const }

function msg(partial: Partial<InboundMessage> & { waId: string }): InboundMessage {
  return {
    waId: partial.waId,
    text: partial.text ?? null,
    messageId: partial.messageId ?? `msg_${Date.now()}`,
    timestamp: partial.timestamp ?? null,
    mediaUrl: partial.mediaUrl ?? null,
    mediaKind: partial.mediaKind ?? null,
    interactiveId: partial.interactiveId ?? null,
    phoneNumberId: null,
    sourceHint: 'demo',
  }
}

describe('pro share pack', () => {
  beforeEach(() => {
    process.env.MAINTAINOS_FORCE_MEMORY = '1'
    delete process.env.MAINTAINOS_WA_OUTBOUND_MEDIA_LIVE
    memReset()
  })

  it('holds pending_share and delivers summary+media on אשר קבלה', async () => {
    const waId = '972505250199'
    const pack: PendingSharePack = {
      ticketId: 'ticket-pro-share-1',
      summary: 'תקלה OC-220\nסניף: בדיקה\nתיאור: מדף עקום',
      media: [
        {
          kind: 'image',
          url: 'https://example.com/shelf.jpg',
          caption: 'מדיה לתקלה OC-220',
        },
      ],
      heldAt: new Date().toISOString(),
    }

    await holdProSharePack({
      waId,
      countryId: MEM_COUNTRY_ID,
      storeId: 'il-store-172',
      storeCode: '172',
      displayName: 'טכנאי בדיקה',
      pack,
    })

    const held = parsePendingShare(memGetSession(waId)?.draft_payload)
    expect(held?.ticketId).toBe(pack.ticketId)
    expect(held?.media).toHaveLength(1)

    const result = await processInboundMessage(
      msg({ waId, text: 'אשר קבלה' }),
      dry,
    )
    expect(result.ok).toBe(true)
    expect(result.reply).toContain('מדף עקום')
    expect(parsePendingShare(memGetSession(waId)?.draft_payload)).toBeNull()
    const outbound = memListInboxMessages(waId).filter(
      (m) => m.direction === 'outbound',
    )
    expect(outbound.some((m) => m.body?.includes('מדף עקום'))).toBe(true)
    expect(outbound.some((m) => m.media_kind === 'image')).toBe(true)
  })

  it('keeps pending_share when pro writes unrelated text', async () => {
    const waId = '972505250198'
    await holdProSharePack({
      waId,
      pack: {
        ticketId: 'ticket-pro-share-2',
        summary: 'סיכום מוחזק',
        media: [],
        heldAt: new Date().toISOString(),
      },
    })
    memUpsertSession({
      ...memGetSession(waId)!,
      thread_kind: 'pro_coord',
      bot_mode: 'never',
    })

    const result = await processInboundMessage(
      msg({ waId, text: 'מה המחיר?' }),
      dry,
    )
    expect(result.reply).toBeNull()
    expect(parsePendingShare(memGetSession(waId)?.draft_payload)?.summary).toBe(
      'סיכום מוחזק',
    )
  })

  it('still delivers after session expires_at lapsed (prod bug)', async () => {
    const waId = '972505250105'
    await holdProSharePack({
      waId,
      countryId: MEM_COUNTRY_ID,
      pack: {
        ticketId: 'ticket-pro-share-expired',
        summary: 'תקלה OC-999\nסניף: בדיקה\nתיאור: דלת שבורה',
        media: [
          {
            kind: 'image',
            url: 'https://example.com/door.jpg',
            caption: 'מדיה',
          },
        ],
        heldAt: new Date().toISOString(),
      },
    })

    // Simulate a stale expires_at left from an old intake session (Nov→Dec).
    memUpsertSession({
      ...memGetSession(waId)!,
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    })
    expect(parsePendingShare(memGetSession(waId)?.draft_payload)?.ticketId).toBe(
      'ticket-pro-share-expired',
    )

    const result = await processInboundMessage(
      msg({ waId, text: 'אשר קבלה' }),
      dry,
    )
    expect(result.ok).toBe(true)
    expect(result.reply).toContain('דלת שבורה')
    expect(parsePendingShare(memGetSession(waId)?.draft_payload)).toBeNull()
    const outbound = memListInboxMessages(waId).filter(
      (m) => m.direction === 'outbound',
    )
    expect(outbound.some((m) => m.body?.includes('דלת שבורה'))).toBe(true)
  })
})
