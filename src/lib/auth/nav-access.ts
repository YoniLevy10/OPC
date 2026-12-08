import type { Actor, MemberRole } from '@/lib/auth/types'
import { canManageUsersRole, hqProductRoles } from '@/lib/auth/roles'

export type NavTool = {
  id: string
  href: string
  label: string
}

const HQ_ROLES: MemberRole[] = hqProductRoles()

function hasHq(actor: Actor): boolean {
  return actor.memberships.some((m) => HQ_ROLES.includes(m.role))
}

function isProductionRuntime(): boolean {
  return (
    process.env.NODE_ENV === 'production' &&
    process.env.NEXT_PUBLIC_MAINTAINOS_FORCE_MEMORY !== '1' &&
    process.env.MAINTAINOS_FORCE_MEMORY !== '1'
  )
}

/**
 * Product nav tools (filtered by canAccess*).
 *
 * Internal archive — reachable by URL only, never in product nav:
 * - /ops/pilot · /ops/alerts · /ops/approvals · /ops/assets · /ops/vendors
 *
 * In More (app-shell TOOL_GROUPS) when access allows:
 * - professionals · documents · reports · activity · users · settings
 *
 * Also archived from product nav (URL only): /ops/tasks
 */
export const ALL_NAV_TOOLS: NavTool[] = [
  { id: 'alerts', href: '/ops/alerts', label: 'מה דורש פעולה' },
  { id: 'inbox', href: '/ops/inbox', label: 'תיבת WhatsApp' },
  { id: 'tasks', href: '/ops/tasks', label: 'משימות' },
  { id: 'approvals', href: '/ops/approvals', label: 'אישורים' },
  { id: 'documents', href: '/ops/documents', label: 'מסמכים' },
  { id: 'pilot', href: '/ops/pilot', label: 'כמה נחסך' },
  { id: 'professionals', href: '/ops/professionals', label: 'אנשי מקצוע' },
  { id: 'assets', href: '/ops/assets', label: 'ציוד וחלקים' },
  { id: 'vendors', href: '/ops/vendors', label: 'ספקים' },
  { id: 'activity', href: '/ops/activity', label: 'היסטוריה' },
  { id: 'reports', href: '/ops/reports', label: 'דוחות' },
  { id: 'users', href: '/ops/users', label: 'משתמשים' },
  { id: 'lab', href: '/ops/lab', label: 'מעבדה' },
  { id: 'simulator', href: '/ops/simulator', label: 'סימולטור WhatsApp' },
  /** Last — always at bottom of tools */
  { id: 'settings', href: '/ops/settings', label: 'הגדרות' },
]

export function canAccessUsers(actor: Actor | null): boolean {
  if (!actor) return false
  return actor.memberships.some((m) => canManageUsersRole(m.role))
}

/** Internal archive — URL only. */
export function canAccessVendors(_actor: Actor | null): boolean {
  return false
}

/** Midrag contact book — HQ ops (Ari) */
export function canAccessProfessionals(actor: Actor | null): boolean {
  if (!actor) return true
  return hasHq(actor)
}

/** Internal archive — URL only. */
export function canAccessAssets(_actor: Actor | null): boolean {
  return false
}

/** Internal archive — כמה נחסך; URL only. */
export function canAccessPilot(_actor: Actor | null): boolean {
  return false
}

export function canAccessReports(actor: Actor | null): boolean {
  if (!actor) return true
  return hasHq(actor)
}

export function canAccessSettings(actor: Actor | null): boolean {
  if (!actor) return true
  return hasHq(actor)
}

/** System status page removed from OC product nav. */
export function canAccessStatus(_actor: Actor | null): boolean {
  return false
}

export function canAccessSimulator(actor: Actor | null): boolean {
  // Demo / lab tooling stays off unless explicitly forced for local QA.
  if (isProductionRuntime()) return false
  if (process.env.MAINTAINOS_FORCE_MEMORY !== '1') return false
  if (!actor) return true
  return hasHq(actor)
}

export function canAccessLab(actor: Actor | null): boolean {
  return canAccessSimulator(actor)
}

/** Internal archive — URL only; not in product nav. */
export function canAccessTasks(_actor: Actor | null): boolean {
  return false
}

export function canAccessInbox(actor: Actor | null): boolean {
  if (!actor) return true
  return hasHq(actor)
}

/** Decisions live on the home board. The separate tab stays reachable by URL. */
export function canAccessAlerts(_actor: Actor | null): boolean {
  return false
}

export function canAccessApprovals(_actor: Actor | null): boolean {
  return false
}

export function canAccessActivity(actor: Actor | null): boolean {
  if (!actor) return true
  return hasHq(actor)
}

const ACCESS: Record<string, (actor: Actor | null) => boolean> = {
  alerts: canAccessAlerts,
  approvals: canAccessApprovals,
  pilot: canAccessPilot,
  inbox: canAccessInbox,
  tasks: canAccessTasks,
  professionals: canAccessProfessionals,
  assets: canAccessAssets,
  vendors: canAccessVendors,
  activity: canAccessActivity,
  reports: canAccessReports,
  status: canAccessStatus,
  settings: canAccessSettings,
  users: canAccessUsers,
  lab: canAccessLab,
  simulator: canAccessSimulator,
}

/** Filter secondary nav tools by actor role. Demo mode shows all non-prod tools. */
export function resolveNavTools(actor: Actor | null): NavTool[] {
  return ALL_NAV_TOOLS.filter((tool) => {
    const check = ACCESS[tool.id]
    return check ? check(actor) : true
  })
}
