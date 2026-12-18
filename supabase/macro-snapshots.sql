-- MacroFlow v8 replayable forecast log and extended signal outcomes.
--
-- PREFLIGHT (read before running anywhere):
--   * Local / disposable databases only until the owner approves it for hosted Supabase.
--   * Requires supabase/signal-outcomes.sql to have been applied first (signal_outcomes must exist).
--   * Purely additive and idempotent: "if not exists" everywhere, nothing removed, no data rewrites.
--     Re-running it changes nothing. Existing v7 rows keep their gross return_bps untouched.
--   * Nothing reads or writes these objects until the app runs with MACROFLOW_EXTENDED_OUTCOMES=true.
--     Apply this file first, then set the flag; with the flag off the app never touches them.
--   * To undo: remove the two macro_snapshot* tables and the four new signal_outcomes columns
--     (gross_return_bps, net_return_bps, mae_bps, mfe_bps). No existing column is changed.
--
-- Written only by /api/signals/run (service role). Server-only: RLS on with no public policies.

-- The exact scored inputs for one hourly run, stored once per distinct content (sha256 digest).
create table if not exists macro_snapshot_inputs (
  digest           text primary key check (digest ~ '^[0-9a-f]{64}$'),
  captured_at      timestamptz not null,
  forecast_version text not null,
  events           jsonb not null,
  context          jsonb not null,
  source_health    jsonb not null,
  created_at       timestamptz not null default now()
);

-- Every market every hour, including grade 'none' (the control group for A/B calls).
create table if not exists macro_snapshots (
  id               text primary key,          -- SYMBOL:YYYY-MM-DDTHH:FORECAST_VERSION
  symbol           text not null,
  captured_at      timestamptz not null,
  forecast_version text not null,
  direction        text not null,
  bias_score       integer not null,
  grade            text not null check (grade in ('A', 'B', 'none')),
  side             text check (side in ('long', 'short')),
  checks           jsonb not null,
  inputs_digest    text not null references macro_snapshot_inputs (digest),
  created_at       timestamptz not null default now(),
  check ((grade = 'none') = (side is null))
);

create index if not exists macro_snapshots_symbol_idx on macro_snapshots (symbol, captured_at);
create index if not exists macro_snapshots_version_idx on macro_snapshots (forecast_version, grade);

alter table macro_snapshot_inputs enable row level security;
alter table macro_snapshots enable row level security;

-- Extended outcome columns. Nullable, so existing rows and the v7 writer are unaffected.
alter table signal_outcomes add column if not exists gross_return_bps double precision;
alter table signal_outcomes add column if not exists net_return_bps   double precision;
alter table signal_outcomes add column if not exists mae_bps          double precision check (mae_bps <= 0);
alter table signal_outcomes add column if not exists mfe_bps          double precision check (mfe_bps >= 0);
