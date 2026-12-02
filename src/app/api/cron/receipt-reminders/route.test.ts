import { beforeEach, describe, expect, it } from 'vitest'
import { memCreate, memGet, memReset } from '@/lib/data/memory-store'
import { israelStoresAsRows } from '@/modules/stores/israel-stores'
import {
  lockEngagement,
  resetEngagementsForTests,
} from '@/modules/engagements/service'
import { GET } from './route'

process.env.MAINTAINOS_FORCE_MEMORY = '1'

describe('receipt reminders cron', () => {
  beforeEach(() => {
    process.env.MAINTAINOS_FORCE_MEMORY = '1'
    memReset()
    resetEngagementsForTests()
  })

  it('sends day-1 soft receipt nudge after ~24h and advances level once', async () => {
    const store = israelStoresAsRows().find((row) => row.code === '6006')
    if (!store) throw new Error('missing store')
    const created = memCreate({
      store,
      description: 'מזגן',
      priority: 'high',
      category: 'hvac',
      reporterPhone: '0501111111',
    })

    await lockEngagement({
      ticketId: created.id,
      professionalName: 'פבל',
      professionalPhone: '0501234567',
      approvedAmount: 400,
      approvedBy: 'ארי',
    })

    const row = memGet(created.id)
    if (!row) throw new Error('missing ticket')
    const old = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString()
    row.status = 'closed'
    row.closed_at = old
    row.store_confirmed_at = old
    row.receipt_reminder_level = 0

    const first = await GET(
      new Request('http://localhost/api/cron/receipt-reminders'),
    )
    const body1 = (await first.json()) as { nudged: number; levels: number[] }
    expect(first.status).toBe(200)
    expect(body1.nudged).toBe(1)
    expect(body1.levels).toEqual([1])
    expect(memGet(created.id)?.receipt_reminder_level).toBe(1)
    expect(
      memGet(created.id)?.events.some((e) => e.event_type === 'receipt_reminder'),
    ).toBe(true)

    const second = await GET(
      new Request('http://localhost/api/cron/receipt-reminders'),
    )
    const body2 = (await second.json()) as { nudged: number }
    expect(body2.nudged).toBe(0)
    expect(memGet(created.id)?.receipt_reminder_level).toBe(1)
  })

  it('reaches day 3 after enough elapsed time across runs', async () => {
    const store = israelStoresAsRows().find((row) => row.code === '6006')
    if (!store) throw new Error('missing store')
    const created = memCreate({
      store,
      description: 'תאורה',
      priority: 'medium',
      category: 'electrical',
    })
    await lockEngagement({
      ticketId: created.id,
      professionalName: 'יוסי',
      professionalPhone: '0509998877',
      approvedAmount: 200,
      approvedBy: 'ארי',
    })
    const row = memGet(created.id)
    if (!row) throw new Error('missing ticket')
    const old = new Date(Date.now() - 3.2 * 86_400_000).toISOString()
    row.status = 'closed'
    row.closed_at = old
    row.store_confirmed_at = old
    row.receipt_reminder_level = 0

    await GET(new Request('http://localhost/api/cron/receipt-reminders'))
    expect(memGet(created.id)?.receipt_reminder_level).toBe(1)

    await GET(new Request('http://localhost/api/cron/receipt-reminders'))
    expect(memGet(created.id)?.receipt_reminder_level).toBe(2)

    await GET(new Request('http://localhost/api/cron/receipt-reminders'))
    expect(memGet(created.id)?.receipt_reminder_level).toBe(3)

    const last = await GET(
      new Request('http://localhost/api/cron/receipt-reminders'),
    )
    const body = (await last.json()) as { nudged: number }
    expect(body.nudged).toBe(0)
  })
})
