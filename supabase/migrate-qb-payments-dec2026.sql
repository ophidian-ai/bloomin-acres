-- QuickBooks Payments for one-time orders (sandbox first) — Dec 2026
-- Stripe keeps the catalogue (products, prices) and Bread Box Club
-- memberships. When PAYMENTS_PROVIDER=quickbooks, website and guest orders
-- are charged through QuickBooks Payments instead of Stripe Checkout.
-- Additive only. Safe to re-run.

-- ── 1. The QuickBooks connection (one row) ──────────────────────────────────
-- Intuit OAuth tokens. The access token lasts about an hour and the refresh
-- token is replaced on every refresh, so they must live in the database (a
-- serverless function can't keep a file). No RLS policies: only the server
-- (service role) can read or write this table — never a browser.
create table if not exists qb_connection (
  id                 smallint primary key default 1 check (id = 1),
  environment        text not null check (environment in ('sandbox', 'production')),
  realm_id           text not null,                -- Intuit company id
  access_token       text not null,
  access_expires_at  timestamptz not null,
  refresh_token      text not null,
  refresh_expires_at timestamptz,
  connected_by       uuid references auth.users on delete set null,
  connected_at       timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
alter table qb_connection enable row level security;
revoke all on qb_connection from anon, authenticated;

drop trigger if exists qb_connection_updated_at on qb_connection;
create trigger qb_connection_updated_at
  before update on qb_connection
  for each row execute function public.set_updated_at();

-- ── 2. Card attempts (slows down stolen-card testing) ───────────────────────
-- One row per charge attempt, written as 'pending' BEFORE the card is charged
-- so simultaneous requests all count toward the limit. The charge endpoint
-- refuses new attempts from an address/account with too many recent
-- failures. 'refunded' marks a charge given back automatically, so replaying
-- that request can't create an order for money already returned.
-- Server-only, like the table above.
create table if not exists qb_charge_attempts (
  id           bigserial primary key,
  request_id   text,                 -- Intuit Request-Id (idempotency key)
  fingerprint  text,                 -- hash of buyer + card token + basket; a retry must match
  charge_id    text,                 -- Intuit charge id once known
  amount_cents integer,
  ip           text,
  email        text,
  user_id      uuid,
  outcome      text not null default 'pending'
               check (outcome in ('pending', 'captured', 'declined', 'error', 'uncertain', 'invalid', 'refunded')),
  is_test      boolean not null default false,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
-- Re-runs: make sure an older copy of the table has every column and the
-- current list of outcomes
alter table qb_charge_attempts add column if not exists request_id   text;
alter table qb_charge_attempts add column if not exists fingerprint  text;
alter table qb_charge_attempts add column if not exists charge_id    text;
alter table qb_charge_attempts add column if not exists amount_cents integer;
alter table qb_charge_attempts drop constraint if exists qb_charge_attempts_outcome_check;
alter table qb_charge_attempts add constraint qb_charge_attempts_outcome_check
  check (outcome in ('pending', 'captured', 'declined', 'error', 'uncertain', 'invalid', 'refunded'));

create index if not exists qb_charge_attempts_ip_idx     on qb_charge_attempts (ip, created_at);
create index if not exists qb_charge_attempts_email_idx  on qb_charge_attempts (email, created_at);
create index if not exists qb_charge_attempts_user_idx   on qb_charge_attempts (user_id, created_at);
create index if not exists qb_charge_attempts_charge_idx on qb_charge_attempts (charge_id);
create index if not exists qb_charge_attempts_req_idx    on qb_charge_attempts (request_id);
alter table qb_charge_attempts enable row level security;
revoke all on qb_charge_attempts from anon, authenticated;

drop trigger if exists qb_charge_attempts_updated_at on qb_charge_attempts;
create trigger qb_charge_attempts_updated_at
  before update on qb_charge_attempts
  for each row execute function public.set_updated_at();

-- ── 3. Orders: QuickBooks charge, test flag, refunds ────────────────────────
-- An order with a qb_charge_id was paid through QuickBooks; one with a
-- stripe_session_id through Stripe Checkout; neither = entered by an admin.
alter table orders add column if not exists qb_charge_id     text;
alter table orders add column if not exists is_test          boolean not null default false;
alter table orders add column if not exists refunded_at      timestamptz;

do $$
begin
  -- One order per QuickBooks charge (a retried checkout can't save two)
  if not exists (select 1 from pg_constraint where conname = 'orders_qb_charge_id_key') then
    alter table orders add constraint orders_qb_charge_id_key unique (qb_charge_id);
  end if;
end $$;
