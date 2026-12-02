import { describe, expect, it } from 'vitest'
import {
  META_WA_TEMPLATES,
  FOLLOWUP_ALL_OK_ACK,
  FOLLOWUP_WANT_UPDATE_ACK,
  defaultDeskAlertTemplateName,
  defaultNewTicketTemplateName,
  defaultProShareTemplateName,
  defaultSessionTemplateName,
  defaultSessionTemplateLang,
  deskAlertParameter,
  newTicketBodyParam,
  isFollowupAllOkReply,
  isFollowupWantUpdateReply,
  isProShareApproveReply,
} from './templates'

describe('META_WA_TEMPLATES', () => {
  it('defines maintainos_followup for outside-24h reopen', () => {
    expect(META_WA_TEMPLATES.followup.metaName).toBe('maintainos_followup')
    expect(META_WA_TEMPLATES.followup.language).toBe('he')
    expect(META_WA_TEMPLATES.followup.category).toBe('UTILITY')
    expect(META_WA_TEMPLATES.followup.body).toContain('Optical Center')
    expect(META_WA_TEMPLATES.followup.quickReplies.every((t) => t.length <= 25)).toBe(
      true,
    )
  })

  it('matches follow-up quick replies and all-ok ack copy', () => {
    expect(isFollowupWantUpdateReply('אשמח לעדכון')).toBe(true)
    expect(isFollowupWantUpdateReply('  אשמח לעדכון  ')).toBe(true)
    expect(isFollowupWantUpdateReply('הכל בסדר תודה')).toBe(false)
    expect(isFollowupAllOkReply('הכל בסדר תודה')).toBe(true)
    expect(isFollowupAllOkReply('אשמח לעדכון')).toBe(false)
    expect(FOLLOWUP_ALL_OK_ACK).toContain('תגובתך התקבלה')
    expect(FOLLOWUP_ALL_OK_ACK).toContain('Optical Center')
    expect(FOLLOWUP_WANT_UPDATE_ACK).toContain('חלון השיחה נפתח')
    expect(FOLLOWUP_WANT_UPDATE_ACK).toContain('Optical Center')
  })

  it('defaults session template from env or maintainos_followup', () => {
    expect(defaultSessionTemplateName()).toMatch(/^[a-z0-9_]+$/)
    expect(defaultSessionTemplateLang()).toBe('he')
  })

  it('defines maintainos_pro_share with approve quick reply', () => {
    expect(META_WA_TEMPLATES.proShare.metaName).toBe('maintainos_pro_share')
    expect(META_WA_TEMPLATES.proShare.language).toBe('he')
    expect(META_WA_TEMPLATES.proShare.category).toBe('UTILITY')
    expect(META_WA_TEMPLATES.proShare.body).toMatch(/תמונה|סרטון/)
    expect(META_WA_TEMPLATES.proShare.quickReplies).toEqual(['אשר קבלה'])
    expect(META_WA_TEMPLATES.proShare.quickReplies[0].length).toBeLessThanOrEqual(
      25,
    )
    expect(isProShareApproveReply('אשר קבלה')).toBe(true)
    expect(isProShareApproveReply('  אשר קבלה  ')).toBe(true)
    expect(isProShareApproveReply('אשמח לעדכון')).toBe(false)
    expect(defaultProShareTemplateName()).toMatch(/^[a-z0-9_]+$/)
  })

  it('defines a one-variable desk alert, separate from the store follow-up', () => {
    expect(META_WA_TEMPLATES.deskAlert.metaName).toBe('maintainos_desk_alert')
    expect(META_WA_TEMPLATES.deskAlert.metaName).not.toBe(
      META_WA_TEMPLATES.followup.metaName,
    )
    expect(META_WA_TEMPLATES.deskAlert.body).toContain('{{1}}')
    const prev = process.env.WHATSAPP_DESK_TEMPLATE
    delete process.env.WHATSAPP_DESK_TEMPLATE
    expect(defaultDeskAlertTemplateName()).toBe('maintainos_desk_alert')
    if (prev === undefined) delete process.env.WHATSAPP_DESK_TEMPLATE
    else process.env.WHATSAPP_DESK_TEMPLATE = prev
    expect(deskAlertParameter('בקשת הוצאה\nסניף 6018')).toBe(
      'בקשת הוצאה סניף 6018',
    )
    expect(deskAlertParameter('   ')).toBe('פריט שמחכה להחלטה')
  })

  it('defines maintainos_new_ticket with URL button base', () => {
    expect(META_WA_TEMPLATES.newTicket.metaName).toBe('maintainos_new_ticket')
    expect(META_WA_TEMPLATES.newTicket.language).toBe('he')
    expect(META_WA_TEMPLATES.newTicket.category).toBe('UTILITY')
    expect(META_WA_TEMPLATES.newTicket.body).toContain('{{1}}')
    expect(META_WA_TEMPLATES.newTicket.body).toContain('{{2}}')
    expect(META_WA_TEMPLATES.newTicket.body).toContain('{{3}}')
    expect(META_WA_TEMPLATES.newTicket.urlButtonBase).toMatch(/\/ops\/tickets$/)
    expect(META_WA_TEMPLATES.newTicket.urlButtonText.length).toBeLessThanOrEqual(
      25,
    )
    const prev = process.env.WHATSAPP_NEW_TICKET_TEMPLATE
    delete process.env.WHATSAPP_NEW_TICKET_TEMPLATE
    expect(defaultNewTicketTemplateName()).toBe('maintainos_new_ticket')
    if (prev === undefined) delete process.env.WHATSAPP_NEW_TICKET_TEMPLATE
    else process.env.WHATSAPP_NEW_TICKET_TEMPLATE = prev
    expect(newTicketBodyParam('סניף\n6018', 'סניף')).toBe('סניף 6018')
    expect(newTicketBodyParam('  ', 'סניף')).toBe('סניף')
  })
})
