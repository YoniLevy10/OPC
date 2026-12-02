import { describe, expect, it, beforeEach } from 'vitest'
import {
  clearAriPendingAction,
  isAriCancelPendingReply,
  isAriConfirmReply,
  peekAriPendingAction,
  recentAriWaFocus,
  recentAriWaTurns,
  rememberAriWaExchange,
  rememberAriWaFocus,
  resetAriWaMemory,
  setAriPendingAction,
  takeAriPendingAction,
} from './agent-wa-memory'

describe('agent-wa-memory', () => {
  beforeEach(() => {
    resetAriWaMemory()
  })

  it('keeps a short turn ring and ticket/store focus for a few turns', () => {
    rememberAriWaExchange('972548102688', 'מה פתוח בחדרה?', 'חדרה: מזגן')
    rememberAriWaFocus('972548102688', {
      ticketId: 't1',
      displayNumber: 'OC-1',
      storeName: 'חדרה',
    })
    expect(recentAriWaTurns('972548102688', 4)).toHaveLength(2)
    expect(recentAriWaFocus('972548102688')?.storeName).toBe('חדרה')
    rememberAriWaExchange('972548102688', 'סמן דחוף', 'סימנתי')
    expect(recentAriWaFocus('972548102688')?.ticketId).toBe('t1')
  })

  it('stashes and takes pending destructive actions', () => {
    setAriPendingAction('972548102688', {
      kind: 'approve_spend',
      spendId: 's1',
      storeName: 'חדרה',
      amount: 400,
      reason: 'טכנאי',
    })
    expect(peekAriPendingAction('972548102688')?.kind).toBe('approve_spend')
    const taken = takeAriPendingAction('972548102688')
    expect(taken?.kind === 'approve_spend' && taken.spendId).toBe('s1')
    expect(peekAriPendingAction('972548102688')).toBeNull()
  })

  it('recognizes confirm / cancel replies', () => {
    expect(isAriConfirmReply('כן')).toBe(true)
    expect(isAriConfirmReply('מאשר')).toBe(true)
    expect(isAriConfirmReply('מה פתוח')).toBe(false)
    expect(isAriCancelPendingReply('לא')).toBe(true)
    expect(isAriCancelPendingReply('בטל')).toBe(true)
    clearAriPendingAction('x')
  })
})
