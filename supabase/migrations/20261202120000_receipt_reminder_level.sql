-- Soft receipt SMS ladder: up to 3 daily nudges after store confirm / close.
-- Additive only; cron falls back when column is missing.

alter table if exists public.tickets
  add column if not exists receipt_reminder_level smallint not null default 0;

comment on column public.tickets.receipt_reminder_level is
  'How many soft receipt-reminder SMSes were sent (0–3) after close.';
