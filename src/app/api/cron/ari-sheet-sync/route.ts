import { NextResponse } from 'next/server'
import { logEvent } from '@/lib/logging'
import { syncAriSheet } from '@/modules/ari-sheet/sync'

export const runtime = 'nodejs'
export const maxDuration = 60

function cronAuthorized(request: Request): boolean {
  if (process.env.MAINTAINOS_FORCE_MEMORY === '1') return true
  const secret = process.env.CRON_SECRET?.trim()
  if (!secret) return false
  const auth = request.headers.get('authorization')
  return (
    auth === `Bearer ${secret}` ||
    request.headers.get('x-cron-secret') === secret ||
    request.headers.get('cron-secret') === secret
  )
}

export async function GET(request: Request) {
  if (!cronAuthorized(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  try {
    const result = await syncAriSheet()
    return NextResponse.json(result, { status: result.ok ? 200 : 207 })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'ari sheet sync failed'
    logEvent('cron:ari-sheet-sync', 'error', message, {})
    return NextResponse.json({ ok: false, error: message }, { status: 502 })
  }
}
