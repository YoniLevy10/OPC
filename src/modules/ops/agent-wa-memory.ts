import type { ChatTurn } from '@/modules/ops/agent-chat'

const MAX_TURNS = 12
const FOCUS_TTL_TURNS = 5

const turnsByWa = new Map<string, ChatTurn[]>()

export type AriWaFocus = {
  ticketId: string | null
  displayNumber: string | null
  storeName: string | null
  /** Turns remaining before focus expires. */
  turnsLeft: number
}

export type AriPendingAction =
  | {
      kind: 'approve_spend'
      spendId: string
      storeName: string
      amount: number
      reason: string
    }
  | {
      kind: 'lock_engagement'
      ticketId: string
      storeName: string
      name: string
      phone: string
      amount?: number
    }
  | {
      kind: 'close_ticket'
      ticketId: string
      storeName: string
      displayNumber: string | null
      status: 'resolved' | 'closed' | 'cancelled'
    }
  | {
      kind: 'approve_bundle'
      spendId: string
      storeName: string
      amount: number
    }

const focusByWa = new Map<string, AriWaFocus>()
const pendingByWa = new Map<string, AriPendingAction>()

/** Last N Ari WhatsApp turns for continuous context (in-process). */
export function recentAriWaTurns(waId: string, limit = 6): ChatTurn[] {
  const key = waId.trim()
  if (!key) return []
  return (turnsByWa.get(key) ?? []).slice(-Math.max(1, limit))
}

export function rememberAriWaTurn(waId: string, turn: ChatTurn): void {
  const key = waId.trim()
  if (!key || !turn.text.trim()) return
  const list = turnsByWa.get(key) ?? []
  list.push({ role: turn.role, text: turn.text.trim().slice(0, 800) })
  turnsByWa.set(key, list.slice(-MAX_TURNS))
  tickFocus(key)
}

export function rememberAriWaExchange(
  waId: string,
  userText: string,
  assistantText: string,
): void {
  rememberAriWaTurn(waId, { role: 'user', text: userText })
  rememberAriWaTurn(waId, { role: 'assistant', text: assistantText })
}

/** Remember last ticket + store for the next few turns. */
export function rememberAriWaFocus(
  waId: string,
  focus: {
    ticketId?: string | null
    displayNumber?: string | null
    storeName?: string | null
  },
): void {
  const key = waId.trim()
  if (!key) return
  const ticketId = focus.ticketId?.trim() || null
  const storeName = focus.storeName?.trim() || null
  const displayNumber = focus.displayNumber?.trim() || null
  if (!ticketId && !storeName && !displayNumber) return
  const prev = focusByWa.get(key)
  focusByWa.set(key, {
    ticketId: ticketId ?? prev?.ticketId ?? null,
    displayNumber: displayNumber ?? prev?.displayNumber ?? null,
    storeName: storeName ?? prev?.storeName ?? null,
    turnsLeft: FOCUS_TTL_TURNS,
  })
}

export function recentAriWaFocus(waId: string): AriWaFocus | null {
  const key = waId.trim()
  if (!key) return null
  const focus = focusByWa.get(key)
  if (!focus || focus.turnsLeft <= 0) return null
  return focus
}

function tickFocus(waId: string): void {
  const focus = focusByWa.get(waId)
  if (!focus) return
  const next = focus.turnsLeft - 1
  if (next <= 0) focusByWa.delete(waId)
  else focusByWa.set(waId, { ...focus, turnsLeft: next })
}

export function setAriPendingAction(
  waId: string,
  action: AriPendingAction,
): void {
  const key = waId.trim()
  if (!key) return
  pendingByWa.set(key, action)
}

export function peekAriPendingAction(waId: string): AriPendingAction | null {
  const key = waId.trim()
  if (!key) return null
  return pendingByWa.get(key) ?? null
}

export function takeAriPendingAction(waId: string): AriPendingAction | null {
  const key = waId.trim()
  if (!key) return null
  const action = pendingByWa.get(key) ?? null
  if (action) pendingByWa.delete(key)
  return action
}

export function clearAriPendingAction(waId: string): void {
  const key = waId.trim()
  if (!key) return
  pendingByWa.delete(key)
}

/** Hebrew / short affirmations that clear a pending destructive action. */
export function isAriConfirmReply(text: string | null | undefined): boolean {
  if (!text) return false
  const t = text
    .trim()
    .replace(/[\u0591-\u05C7]/g, '')
    .replace(/[!?.]+$/g, '')
    .replace(/\s+/g, ' ')
  if (!t) return false
  return /^(כן|כֵן|מאשר|מאשרת|תאשר|תאשרי|בסדר|אוקיי|ok|okay|yes|y|confirm|אשר)$/i.test(
    t,
  )
}

export function isAriCancelPendingReply(text: string | null | undefined): boolean {
  if (!text) return false
  const t = text
    .trim()
    .replace(/[\u0591-\u05C7]/g, '')
    .replace(/[!?.]+$/g, '')
    .replace(/\s+/g, ' ')
  return /^(לא|בטל|ביטול|cancel|no|nope)$/i.test(t)
}

/** Test helper — clear in-memory WA chat rings. */
export function resetAriWaMemory(): void {
  turnsByWa.clear()
  focusByWa.clear()
  pendingByWa.clear()
}
