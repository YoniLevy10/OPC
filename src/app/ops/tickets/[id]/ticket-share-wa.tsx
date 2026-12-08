'use client'

import { useEffect, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Share2 } from 'lucide-react'
import { usePhrase } from '@/components/i18n/locale-provider'
import { Button } from '@/components/ui/button'
import { Field, Input } from '@/components/ui/input'
import { Modal } from '@/components/ui/overlay'
import { ErrorState, Notice } from '@/components/ui/primitives'
import { cn } from '@/lib/utils'

type ShareVariant = 'ghost' | 'secondary' | 'primary'

type BookContact = {
  id: string
  full_name: string
  phone: string | null
  trade: string | null
}

/**
 * Share ticket pack to an external WhatsApp number (pro_coord, no engagement lock).
 * Book suggestions fill the form — manual entry remains.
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
  const [pending, startTransition] = useTransition()
  const [phone, setPhone] = useState('')
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [book, setBook] = useState<BookContact[]>([])
  const [bookLoading, setBookLoading] = useState(false)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setBookLoading(true)
    void fetch('/api/professionals?limit=50', { credentials: 'same-origin' })
      .then(async (res) => {
        const json = (await res.json().catch(() => ({}))) as {
          professionals?: BookContact[]
        }
        if (cancelled) return
        const rows = Array.isArray(json.professionals)
          ? json.professionals.filter((row) => row.phone?.trim())
          : []
        setBook(rows.slice(0, 12))
      })
      .catch(() => {
        if (!cancelled) setBook([])
      })
      .finally(() => {
        if (!cancelled) setBookLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open])

  function onShare() {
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
        setNotice(
          json.awaitingApproval
            ? json.dryRun
              ? p('נשלחה תבנית אישור למקצוען (הדגמה) — החבילה תישלח אחרי «אשר קבלה»')
              : p('נשלחה תבנית אישור למקצוען — אחרי «אשר קבלה» יישלחו התקלה והתמונה')
            : json.dryRun
              ? p('חבילת תקלה נשמרה לשיחת מקצוען במצב הדגמה')
              : p('חבילת תקלה נשלחה'),
        )
        setOpen(false)
        setPhone('')
        setName('')
        if (json.sessionWaId) {
          router.push(
            `/ops/inbox?wa=${encodeURIComponent(String(json.sessionWaId))}`,
          )
        } else {
          router.refresh()
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : p('שיתוף נכשל'))
      }
    })
  }

  return (
    <>
      <Button
        type="button"
        variant={variant}
        size="sm"
        className={className ?? 'h-8 gap-1.5 px-2'}
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          setError(null)
          setNotice(null)
          setOpen(true)
        }}
      >
        <Share2 className="h-3.5 w-3.5" aria-hidden />
        {p('שתף בוואטסאפ')}
      </Button>

      <Modal
        open={open}
        onOpenChange={setOpen}
        title={p('שתף תקלה בוואטסאפ')}
        description={p(
          'מספר חיצוני — בלי נעילת מחיר. מחוץ לחלון 24ש׳ נשלחת תבנית «אשר קבלה», ואז אוטומטית תקלה + תמונה/סרטון.',
        )}
      >
        <div className="grid gap-3">
          {bookLoading ? (
            <p className="t-meta text-ink-3">{p('טוען אנשי קשר…')}</p>
          ) : book.length > 0 ? (
            <div className="grid gap-1.5">
              <p className="t-meta text-ink-3">{p('מהפנקס')}</p>
              <ul className="flex max-h-36 flex-col gap-1 overflow-y-auto">
                {book.map((contact) => {
                  const selected =
                    phone.trim() === (contact.phone ?? '').trim() &&
                    name.trim() === contact.full_name.trim()
                  return (
                    <li key={contact.id}>
                      <button
                        type="button"
                        disabled={pending}
                        onClick={() => {
                          setPhone(contact.phone?.trim() || '')
                          setName(contact.full_name.trim())
                          setError(null)
                        }}
                        className={cn(
                          'flex w-full items-center justify-between gap-2 rounded-[var(--radius-md)] border px-3 py-2 text-start transition-colors',
                          selected
                            ? 'border-[var(--tenant)] bg-[var(--tenant-soft)]/40'
                            : 'border-border bg-surface hover:bg-surface-sunken/50',
                        )}
                      >
                        <span className="min-w-0">
                          <span className="t-body block truncate text-ink">
                            {contact.full_name}
                          </span>
                          <span className="t-meta t-num block text-ink-3" dir="ltr">
                            {contact.phone}
                            {contact.trade ? ` · ${contact.trade}` : ''}
                          </span>
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          ) : null}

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
          {error ? <ErrorState title={p('שגיאה')} description={error} /> : null}
          {notice ? <Notice tone="progress">{notice}</Notice> : null}
          <Button
            type="button"
            disabled={pending || !phone.trim()}
            onClick={onShare}
          >
            {pending ? p('שולח…') : p('שתף למספר')}
          </Button>
        </div>
      </Modal>
    </>
  )
}
