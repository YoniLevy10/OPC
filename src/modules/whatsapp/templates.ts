/**
 * Approved Meta WhatsApp Cloud API templates (outside 24h care window).
 * Submit via Business Manager — see docs/META_WHATSAPP_TEMPLATE_FOLLOWUP.md
 */

export const META_WA_TEMPLATES = {
  /** Ops inbox: reopen conversation after 24h (no body variables). */
  followup: {
    metaName: 'maintainos_followup',
    language: 'he',
    category: 'UTILITY' as const,
    body: [
      'שלום, צוות התחזוקה של Optical Center כאן.',
      'יש לנו עדכון לגבי דיווח שפתחתם.',
      'נא להשיב להודעה זו כדי שנמשיך את השיחה.',
    ].join('\n'),
    quickReplies: ['אשמח לעדכון', 'הכל בסדר תודה'] as const,
  },
  /**
   * Ops owner alert when the 24h window is closed.
   * One body variable: a short headline. Not the store follow-up template.
   */
  deskAlert: {
    metaName: 'maintainos_desk_alert',
    language: 'he',
    category: 'UTILITY' as const,
    body: [
      'יש פריט שמחכה להחלטה: {{1}}',
      'פתחו את מסך האישורים במערכת.',
    ].join('\n'),
  },
  /** Optional parameterized utility (ticket display number). */
  ticketUpdate: {
    metaName: 'maintainos_ticket_update',
    language: 'he',
    category: 'UTILITY' as const,
    body: [
      'עדכון לתקלה {{1}}: יש לנו מידע חדש מהצוות.',
      'נא להשיב להודעה זו להמשך הטיפול.',
    ].join('\n'),
  },
  /**
   * Cold outreach to a professional: open the 24h window, then deliver
   * the held ticket pack (summary + photo/video) after they tap approve.
   */
  proShare: {
    metaName: 'maintainos_pro_share',
    language: 'he',
    category: 'UTILITY' as const,
    body: [
      'שלום, צוות האחזקה של Optical Center.',
      'כדי לקבל את תיאור התקלה והתמונה/סרטון — יש לאשר את ההודעה.',
      'לחצו על הכפתור למטה.',
    ].join('\n'),
    quickReplies: ['אשר קבלה'] as const,
  },
  /**
   * Desk alert when a ticket opens and free-text WA is outside the 24h window.
   * Body: display #, store, summary. URL button → tickets queue (static;
   * Meta rejected variable-ratio / button-example on dynamic path — ticket id stays in body).
   */
  newTicket: {
    metaName: 'maintainos_new_ticket',
    language: 'he',
    category: 'UTILITY' as const,
    body: [
      'נפתחה תקלה חדשה במערכת MaintainOS.',
      'מספר תקלה: {{1}}',
      'סניף: {{2}}',
      'תיאור קצר: {{3}}',
      'לחצו על הכפתור כדי לפתוח את רשימת התקלות בדסק ולטפל בכרטיס.',
    ].join('\n'),
    urlButtonBase: 'https://opc-jerusalem.vercel.app/ops/tickets',
    urlButtonText: 'פתח תקלה',
  },
} as const

const [FOLLOWUP_WANT_UPDATE, FOLLOWUP_ALL_OK] =
  META_WA_TEMPLATES.followup.quickReplies

/** Normalize inbound for matching follow-up quick-reply titles. */
function normalizeFollowupReply(text: string): string {
  return text
    .trim()
    .replace(/[\u0591-\u05C7]/g, '')
    .replace(/\s+/g, ' ')
}

/** Store tapped «אשמח לעדכון» on maintainos_followup — deliver held Ops notice. */
export function isFollowupWantUpdateReply(
  text: string | null | undefined,
): boolean {
  if (!text) return false
  return normalizeFollowupReply(text) === FOLLOWUP_WANT_UPDATE
}

/** Store tapped «הכל בסדר תודה» — ack only; do not send held notice. */
export function isFollowupAllOkReply(text: string | null | undefined): boolean {
  if (!text) return false
  return normalizeFollowupReply(text) === FOLLOWUP_ALL_OK
}

/** Reply when the store says everything is fine after the follow-up template. */
export const FOLLOWUP_ALL_OK_ACK =
  'תודה — תגובתך התקבלה.\nצוות האחזקה של Optical Center לשירותכם.'

/** Reply when they want an update but Ops has no held pending_notice. */
export const FOLLOWUP_WANT_UPDATE_ACK =
  'קיבלנו — חלון השיחה נפתח מחדש.\nצוות האחזקה של Optical Center ימשיך לעדכן אתכם כאן.'

/** Default session-reopen template name (env WHATSAPP_SESSION_TEMPLATE overrides). */
export function defaultSessionTemplateName(): string {
  return (
    process.env.WHATSAPP_SESSION_TEMPLATE?.trim() ||
    META_WA_TEMPLATES.followup.metaName
  )
}

export function defaultSessionTemplateLang(): string {
  return (
    process.env.WHATSAPP_SESSION_TEMPLATE_LANG?.trim() ||
    META_WA_TEMPLATES.followup.language
  )
}

/** Desk alert when free text is rejected outside the 24h window. */
export function defaultDeskAlertTemplateName(): string {
  return (
    process.env.WHATSAPP_DESK_TEMPLATE?.trim() ||
    META_WA_TEMPLATES.deskAlert.metaName
  )
}

/** Professional share-invite template (env WHATSAPP_PRO_SHARE_TEMPLATE overrides). */
export function defaultProShareTemplateName(): string {
  return (
    process.env.WHATSAPP_PRO_SHARE_TEMPLATE?.trim() ||
    META_WA_TEMPLATES.proShare.metaName
  )
}

export function defaultProShareTemplateLang(): string {
  return (
    process.env.WHATSAPP_PRO_SHARE_TEMPLATE_LANG?.trim() ||
    META_WA_TEMPLATES.proShare.language
  )
}

const [PRO_SHARE_APPROVE] = META_WA_TEMPLATES.proShare.quickReplies

function normalizeTemplateReply(text: string): string {
  return text
    .trim()
    .replace(/[\u0591-\u05C7]/g, '')
    .replace(/\s+/g, ' ')
}

/** Pro tapped «אשר קבלה» on maintainos_pro_share. */
export function isProShareApproveReply(
  text: string | null | undefined,
): boolean {
  if (!text) return false
  return normalizeTemplateReply(text) === PRO_SHARE_APPROVE
}

/** Meta body parameters reject newlines and long runs of spaces. */
export function deskAlertParameter(message: string): string {
  const flat = message
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, 200)
  return flat || 'פריט שמחכה להחלטה'
}

/** New-ticket template name (env WHATSAPP_NEW_TICKET_TEMPLATE overrides). */
export function defaultNewTicketTemplateName(): string {
  return (
    process.env.WHATSAPP_NEW_TICKET_TEMPLATE?.trim() ||
    META_WA_TEMPLATES.newTicket.metaName
  )
}

export function defaultNewTicketTemplateLang(): string {
  return (
    process.env.WHATSAPP_NEW_TICKET_TEMPLATE_LANG?.trim() ||
    META_WA_TEMPLATES.newTicket.language
  )
}

/** Flatten a body variable for Meta template params. */
export function newTicketBodyParam(value: string, fallback: string): string {
  const flat = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, 200)
  return flat || fallback
}
