import 'server-only'

import { deskNotifyPhones } from '@/lib/data/ops-ledger'
import { logEvent } from '@/lib/logging'
import {
  isWhatsAppOutsideWindowError,
  sendWhatsAppTemplate,
  sendWhatsAppText,
  type SendWhatsAppResult,
} from '@/modules/whatsapp/send'
import {
  defaultDeskAlertTemplateName,
  defaultNewTicketTemplateLang,
  defaultNewTicketTemplateName,
  deskAlertParameter,
  META_WA_TEMPLATES,
  newTicketBodyParam,
} from '@/modules/whatsapp/templates'
import { notifyOpsDeskPush } from '@/modules/push/send'

function failedSend(err: unknown): SendWhatsAppResult {
  logEvent('notify:phone', 'warn', 'whatsapp_failed', {
    error: err instanceof Error ? err.message : String(err),
  })
  return { ok: false, dryRun: false, waMessageId: null }
}

function isTicketCreatedMeta(meta?: Record<string, unknown>): boolean {
  return meta?.kind === 'ticket_created'
}

export async function notifyPhone(
  to: string,
  message: string,
  meta?: Record<string, unknown>,
  forceDryRun = false,
) {
  const text = message.trim()
  if (!text || !to.trim()) return
  const dry = forceDryRun || process.env.MAINTAINOS_FORCE_MEMORY === '1'
  // SMS disabled for pilot cost — WhatsApp / ops web only.
  let whatsapp = await sendWhatsAppText({
    toWaId: to,
    text,
    purpose: 'status_update',
    skipFailureQueue: true,
    forceDryRun: dry,
  }).catch(failedSend)

  const outsideWindow =
    !whatsapp.ok &&
    !whatsapp.skippedByPolicy &&
    isWhatsAppOutsideWindowError(
      whatsapp.error,
      whatsapp.errorCode,
      whatsapp.errorSubcode,
    )

  if (outsideWindow) {
    const ticketId =
      typeof meta?.ticketId === 'string' ? meta.ticketId.trim() : ''
    const useNewTicket = isTicketCreatedMeta(meta) && Boolean(ticketId)
    const template = useNewTicket
      ? await sendWhatsAppTemplate({
          toWaId: to,
          templateName: defaultNewTicketTemplateName(),
          languageCode: defaultNewTicketTemplateLang(),
          bodyParameters: [
            newTicketBodyParam(
              typeof meta?.displayNumber === 'string'
                ? meta.displayNumber
                : '',
              'תקלה',
            ),
            newTicketBodyParam(
              typeof meta?.storeLabel === 'string' ? meta.storeLabel : '',
              'סניף',
            ),
            newTicketBodyParam(
              typeof meta?.summary === 'string' ? meta.summary : text,
              'פרטים בדסק',
            ),
          ],
          purpose: 'status_update',
          skipFailureQueue: true,
          forceDryRun: dry,
          ticketId,
        }).catch(failedSend)
      : await sendWhatsAppTemplate({
          toWaId: to,
          templateName: defaultDeskAlertTemplateName(),
          languageCode:
            process.env.WHATSAPP_DESK_TEMPLATE_LANG?.trim() ||
            META_WA_TEMPLATES.deskAlert.language,
          bodyParameters: [deskAlertParameter(text)],
          purpose: 'status_update',
          skipFailureQueue: true,
          forceDryRun: dry,
        }).catch(failedSend)
    logEvent(
      'notify:phone',
      template.ok ? 'info' : 'warn',
      useNewTicket ? 'new_ticket_template' : 'desk_template',
      {
        ...meta,
        ok: template.ok,
        dryRun: template.dryRun,
        error: template.error ?? null,
      },
    )
    if (template.ok) whatsapp = template
  }

  logEvent('notify:phone', 'info', 'sent', {
    ...meta,
    sms: false,
    whatsapp: whatsapp.ok,
    outsideWindow,
  })
}

/** Tell desk notify phones. Decisions stay in /ops/approvals. */
export async function notifyAri(message: string, meta?: Record<string, unknown>) {
  const forceDryRun = meta?.dryRun === true
  const text = message.trim()
  await Promise.all(
    deskNotifyPhones().map((phone) => notifyPhone(phone, message, meta, forceDryRun)),
  )
  // Web Push to HQ Ops who enabled notifications — never blocks WhatsApp.
  if (!forceDryRun && text) {
    const url =
      typeof meta?.url === 'string' && meta.url.trim()
        ? meta.url.trim()
        : '/ops'
    const tag =
      typeof meta?.tag === 'string' && meta.tag.trim()
        ? meta.tag.trim()
        : 'ops-desk'
    void notifyOpsDeskPush({
      title:
        typeof meta?.title === 'string' && meta.title.trim()
          ? meta.title.trim().slice(0, 80)
          : 'MaintainOS · דסק',
      body: text,
      url,
      tag,
    }).catch((err: unknown) => {
      logEvent('notify:push', 'warn', 'ops_desk_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
    })
  }
}
