'use client'

import { FormEvent, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { ActionMenu } from '@/components/ui/action-menu'
import { Button } from '@/components/ui/button'
import { Field, Textarea } from '@/components/ui/input'
import { Modal } from '@/components/ui/overlay'
import { usePhrase } from '@/components/i18n/locale-provider'
import { useToast } from '@/components/ui/toast'
import { TM } from '@/lib/toast-messages'

/**
 * Secondary row actions (note + delete) behind ⋯ so the primary CTA stays alone.
 */
export function TicketQueueMore({
  ticketId,
  ticketTitle,
  label,
}: {
  ticketId: string
  ticketTitle: string
  label: string
}) {
  const p = usePhrase()
  const toast = useToast()
  const router = useRouter()
  const [noteOpen, setNoteOpen] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  async function onSaveNote(e: FormEvent) {
    e.preventDefault()
    const text = note.trim()
    if (!text) return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`/api/tickets/${ticketId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: text }),
      })
      const json = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) throw new Error(json.error || p('שמירת ההערה נכשלה'))
      setNote('')
      setNoteOpen(false)
      toast.push({ title: p('ההערה נשמרה'), tone: 'success' })
    } catch (err) {
      setError(err instanceof Error ? err.message : p('שמירת ההערה נכשלה'))
    } finally {
      setBusy(false)
    }
  }

  async function onDelete() {
    const ok = window.confirm(
      p('למחוק את התקלה {label}? הפעולה סופית.', { label }),
    )
    if (!ok) return
    setBusy(true)
    try {
      const res = await fetch(`/api/tickets/${ticketId}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      })
      const data = (await res.json().catch(() => null)) as { error?: string } | null
      if (!res.ok) throw new Error(data?.error || p('המחיקה נכשלה'))
      toast.push({ title: TM.ticketDeleted, tone: 'success' })
      startTransition(() => router.refresh())
    } catch (err) {
      toast.push({
        title: err instanceof Error ? err.message : p('המחיקה נכשלה'),
        tone: 'critical',
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <ActionMenu
        label={p('עוד פעולות')}
        align="end"
        className="shrink-0"
        items={[
          {
            key: 'note',
            label: p('הערה'),
            disabled: busy || pending,
            onSelect: () => {
              setError(null)
              setNoteOpen(true)
            },
          },
          {
            key: 'delete',
            label: p('מחיקה'),
            tone: 'critical',
            disabled: busy || pending,
            onSelect: () => {
              void onDelete()
            },
          },
        ]}
      />

      <Modal
        open={noteOpen}
        onOpenChange={setNoteOpen}
        title={p('הערה על התקלה')}
        description={ticketTitle}
      >
        <form onSubmit={(e) => void onSaveNote(e)} className="space-y-3">
          <Field label={p('הערה אישית שלי')} htmlFor={`queue-more-note-${ticketId}`}>
            <Textarea
              id={`queue-more-note-${ticketId}`}
              rows={4}
              value={note}
              disabled={busy}
              onChange={(e) => setNote(e.target.value)}
              placeholder={p('רשמו הערה אישית על התקלה…')}
              autoFocus
            />
          </Field>
          {error ? (
            <p role="alert" className="t-meta text-[var(--signal-critical)]">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => setNoteOpen(false)}
            >
              {p('ביטול')}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={busy || !note.trim()}
            >
              {busy ? p('שומר…') : p('שמור הערה')}
            </Button>
          </div>
        </form>
      </Modal>
    </>
  )
}
