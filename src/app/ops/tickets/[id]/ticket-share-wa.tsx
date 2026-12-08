'use client'

import { useEffect, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Share2 } from 'lucide-react'
import { usePhrase } from '@/components/i18n/locale-provider'
import { Button } from '@/components/ui/button'
import { Field, Input } from '@/components/ui/input'
import { Modal } from '@/components/ui/overlay'
import { EmptyState, ErrorState, Notice } from '@/components/ui/primitives'
import { cn } from '@/lib/utils'

type ShareVariant = 'ghost' | 'secondary' | 'primary'

type ProSuggestion = {
  id: string
  full_name: string
  phone: string | null
  phone_masked: string | null
  trade: string | null
  reason: string
}

type ShareTab = 'book' | 'external'

/**
 * Same share flow as Inbox: book → forward-pro (engagement lock),
 * external phone → forward-external (no lock). Outside 24h → «אשר קבלה» then auto pack.
 */
export function TicketShareWaButton({
  ticketId,
  variant = 'ghost',
  className,
}: {
  ticketId: string
  variant?: ShareVariant
  className?: string
}) {
  const p = usePhrase()
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<ShareTab>('book')
  const [pending, startTransition] = useTransition()
  const [phone, setPhone] = useState('')
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [suggestions, setSuggestions] = useState<ProSuggestion[]>([])
  const [bookLoading, setBookLoading] = useState(false)
  const [bookError, setBookError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setBookLoading(true)
    setBookError(null)
    void fetch(
      `/api/inbox/tickets/${encodeURIComponent(ticketId)}/pro-suggestions`,
      { credentials: 'same-origin' },
    )
      .then(async (res) => {
        const json = (await res.json().catch(() => ({}))) as {
          suggestions?: ProSuggestion[]
          error?: string
        }
        if (cancelled) return
        if (!res.ok) {
          setBookError(json.error || p('טעינת הצעות נכשלה'))
          setSuggestions([])
          return
        }
        setSuggestions(Array.isArray(json.suggestions) ? json.suggestions : [])
      })
      .catch(() => {
        if (!cancelled) {
          setBookError(p('טעינת הצעות נכשלה'))
          setSuggestions([])
        }
      })
      .finally(() => {
        if (!cancelled) setBookLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, ticketId])

  function resetForm() {
    setPhone('')
    setName('')
    setTab('book')
    setError(null)
    setSuggestions([])
    setBookError(null)
  }

  function finishShare(json: {
    awaitingApproval?: boolean
    dryRun?: boolean
    engagementLocked?: boolean
    sessionWaId?: string
  }) {
    const parts: string[] = []
    if (json.awaitingApproval) {
      parts.push(
        json.dryRun
          ? p(
              'נשלחה תבנית אישור למקצוען (הדגמה) — החבילה תישלח אחרי «אשר קבלה»',
            )
          : p(
              'נשלחה תבנית אישור למקצוען — אחרי «אשר קבלה» יישלחו התקלה והתמונה',
            ),
      )
    } else if (json.dryRun) {
      parts.push(p('חבילת תקלה נשמרה לשיחת מקצוען במצב הדגמה (ללא שליחה חיה)'))
    } else {
      parts.push(p('חבילת תקלה נשלחה למקצוען'))
    }
    if (json.engagementLocked) {
      parts.push(p('התקלה סומנה כמשובצת'))
    }
    setNotice(parts.join(' · '))
    setOpen(false)
    resetForm()
    if (json.sessionWaId) {
      router.push(
        `/ops/inbox?wa=${encodeURIComponent(String(json.sessionWaId))}`,
      )
    } else {
      router.refresh()
    }
  }

  function shareToProfessional(professionalId: string) {
    setError(null)
    setNotice(null)
    startTransition(async () => {
      try {
        const res = await fetch('/api/inbox/forward-pro', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticketId, professionalId }),
        })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(json.error || p('שיתוף נכשל'))
        finishShare(json)
      } catch (err) {
        setError(err instanceof Error ? p(err.message) : p('שיתוף נכשל'))
      }
    })
  }

  function shareToExternalPhone() {
    setError(null)
    setNotice(null)
    startTransition(async () => {
      try {
        const res = await fetch('/api/inbox/forward-external', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ticketId,
            phone: phone.trim(),
            name: name.trim() || null,
          }),
        })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(json.error || p('שיתוף נכשל'))
        finishShare(json)
      } catch (err) {
        setError(err instanceof Error ? p(err.message) : p('שיתוף נכשל'))
      }
    })
  }

  return (
    <>
      <Button
        type="button"
        variant={variant}
        size="sm"
        aria-label={p('שתף בוואטסאפ')}
        className={className ?? 'h-8 gap-1.5 px-2'}
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          setError(null)
          setNotice(null)
          setOpen(true)
        }}
      >
        <Share2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
        {/* Full label on md+; compact on phone so queue rows keep title width */}
        <span className="max-md:hidden">{p('שתף בוואטסאפ')}</span>
        <span className="md:hidden">{p('שתף')}</span>
      </Button>

      <Modal
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          if (!next) resetForm()
        }}
        title={p('שתף תקלה עם מקצוען')}
        description={p(
          'ספר קשרים או מספר חיצוני — תיפתח שיחת תיאום. מחוץ לחלון 24ש׳ נשלחת תבנית «אשר קבלה», ואז אוטומטית תקלה + תמונה/סרטון.',
        )}
      >
        <div className="grid gap-3">
          <div className="flex gap-1 rounded-[var(--radius-md)] border border-border p-1">
            <button
              type="button"
              className={cn(
                'flex-1 rounded-[var(--radius-sm)] px-2 py-1.5 text-[12px]',
                tab === 'book'
                  ? 'bg-[var(--wa-send,#128C7E)] text-white'
                  : 'text-ink-2',
              )}
              onClick={() => setTab('book')}
            >
              {p('ספר קשרים')}
            </button>
            <button
              type="button"
              className={cn(
                'flex-1 rounded-[var(--radius-sm)] px-2 py-1.5 text-[12px]',
                tab === 'external'
                  ? 'bg-[var(--wa-send,#128C7E)] text-white'
                  : 'text-ink-2',
              )}
              onClick={() => setTab('external')}
            >
              {p('מספר חיצוני')}
            </button>
          </div>

          {tab === 'book' ? (
            <>
              {bookLoading ? (
                <p className="t-meta text-ink-3">{p('טוען הצעות…')}</p>
              ) : null}
              {bookError ? (
                <ErrorState title={p('שגיאה')} description={bookError} />
              ) : null}
              {!bookLoading && !bookError && suggestions.length === 0 ? (
                <EmptyState
                  title={p('אין מקצוענים מתאימים')}
                  description={p(
                    'הוסיפו אנשי מקצוע עם טלפון ומקצוע בספר הקשרים',
                  )}
                />
              ) : null}
              {suggestions.length > 0 ? (
                <ul className="max-h-[min(50dvh,360px)] divide-y divide-border overflow-y-auto rounded-[var(--radius-md)] border border-border">
                  {suggestions.map((pro) => (
                    <li key={pro.id}>
                      <button
                        type="button"
                        disabled={pending}
                        onClick={() => shareToProfessional(pro.id)}
                        className="flex w-full flex-col gap-0.5 px-3 py-3 text-start transition-colors hover:bg-surface-sunken/50 disabled:opacity-50"
                      >
                        <span className="t-body-strong text-ink">
                          {pro.full_name}
                        </span>
                        <span className="t-caption text-ink-2">
                          {pro.trade || p('מקצוע כללי')}
                          {pro.phone_masked ? ` · ${pro.phone_masked}` : ''}
                        </span>
                        <span className="t-caption text-ink-3">{pro.reason}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
              <p className="t-caption text-ink-3">
                {p(
                  'בחירה מהספר נועלת שיבוץ ומחיר כשיש הצעת מחיר — כמו בתיבת WhatsApp.',
                )}
              </p>
            </>
          ) : (
            <>
              <Field label={p('טלפון')} htmlFor="share-wa-phone">
                <Input
                  id="share-wa-phone"
                  dir="ltr"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="050…"
                  disabled={pending}
                />
              </Field>
              <Field label={p('שם (רשות)')} htmlFor="share-wa-name">
                <Input
                  id="share-wa-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  disabled={pending}
                />
              </Field>
              <p className="t-caption text-ink-3">
                {p(
                  'נשלחת חבילת תקלה עם מדיה לשיחת תיאום — בלי נעילת מחיר אוטומטית.',
                )}
              </p>
              <Button
                type="button"
                disabled={pending || !phone.trim()}
                onClick={shareToExternalPhone}
              >
                {pending ? p('שולח…') : p('שתף למספר')}
              </Button>
            </>
          )}

          {error ? <ErrorState title={p('שגיאה')} description={error} /> : null}
          {notice ? <Notice tone="progress">{notice}</Notice> : null}
        </div>
      </Modal>
    </>
  )
}
