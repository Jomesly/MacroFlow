-- Disposable local database only. All fixtures roll back.
-- Requires supabase/signal-outcomes.sql and supabase/macro-snapshots.sql applied locally.
-- The snapshot log is server-only, rejects impossible values, keeps one row per market hour and
-- version, and the extended outcome columns are optional for existing writers.
\set ON_ERROR_STOP on
begin;
do $$
declare v_digest text := repeat('a', 64);
begin
  if not (select relrowsecurity from pg_class where oid = 'public.macro_snapshots'::regclass) then
    raise exception 'macro_snapshots must have row level security enabled';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.macro_snapshot_inputs'::regclass) then
    raise exception 'macro_snapshot_inputs must have row level security enabled';
  end if;

  if exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename in ('macro_snapshot_inputs', 'macro_snapshots')
  ) then
    raise exception 'snapshot tables must have no RLS policies';
  end if;

  insert into public.macro_snapshot_inputs (digest, captured_at, forecast_version, events, context, source_health)
    values (v_digest, '2026-12-18T09:05:00Z', 'test-v8', '[]', '{}', '{}');

  begin
    insert into public.macro_snapshot_inputs (digest, captured_at, forecast_version, events, context, source_health)
      values ('not-a-digest', '2026-12-18T09:05:00Z', 'test-v8', '[]', '{}', '{}');
    raise exception 'a malformed digest must be rejected';
  exception when check_violation then null;
  end;

  insert into public.macro_snapshots (id, symbol, captured_at, forecast_version, direction, bias_score, grade, side, checks, inputs_digest)
    values ('GBPUSD:2026-12-18T09:test-v8', 'GBPUSD', '2026-12-18T09:05:00Z', 'test-v8', 'neutral', 4, 'none', null, '[]', v_digest);
  insert into public.macro_snapshots (id, symbol, captured_at, forecast_version, direction, bias_score, grade, side, checks, inputs_digest)
    values ('GBPUSD:2026-12-18T09:test-v8', 'GBPUSD', '2026-12-18T09:35:00Z', 'test-v8', 'bullish', 60, 'A', 'long', '[]', v_digest)
    on conflict (id) do nothing;
  if not exists (
    select 1 from public.macro_snapshots
    where id = 'GBPUSD:2026-12-18T09:test-v8'
      and captured_at = '2026-12-18T09:05:00Z' and grade = 'none' and side is null
      and bias_score = 4 and inputs_digest = v_digest
  ) then
    raise exception 'a duplicate snapshot must preserve the original row';
  end if;

  begin
    insert into public.macro_snapshots (id, symbol, captured_at, forecast_version, direction, bias_score, grade, side, checks, inputs_digest)
      values ('EURUSD:2026-12-18T09:test-v8', 'EURUSD', '2026-12-18T09:05:00Z', 'test-v8', 'bullish', 60, 'A', null, '[]', v_digest);
    raise exception 'a graded snapshot without a side must be rejected';
  exception when check_violation then null;
  end;

  begin
    insert into public.macro_snapshots (id, symbol, captured_at, forecast_version, direction, bias_score, grade, side, checks, inputs_digest)
      values ('USDJPY:2026-12-18T09:test-v8', 'USDJPY', '2026-12-18T09:05:00Z', 'test-v8', 'neutral', 0, 'none', null, '[]', repeat('b', 64));
    raise exception 'a snapshot must reference stored inputs';
  exception when foreign_key_violation then null;
  end;

  -- The v7 writer's insert (no extended columns) still works.
  insert into public.signal_outcomes (id, symbol, side, grade, forecast_version, bias_score, issued_at, checks)
    values ('GBPUSD:2026-12-18T09', 'GBPUSD', 'long', 'A', 'test-v7', 55, '2026-12-18T09:05:00Z', '[]');
  if not exists (
    select 1 from public.signal_outcomes
    where id = 'GBPUSD:2026-12-18T09' and outcome = 'open' and return_bps is null
      and gross_return_bps is null and net_return_bps is null and mae_bps is null and mfe_bps is null
  ) then
    raise exception 'the legacy writer must leave extended outcomes null';
  end if;
  update public.signal_outcomes set gross_return_bps = 12.5, net_return_bps = 11, mae_bps = -4, mfe_bps = 20
    where id = 'GBPUSD:2026-12-18T09';

  begin
    update public.signal_outcomes set mae_bps = 3 where id = 'GBPUSD:2026-12-18T09';
    raise exception 'a positive adverse excursion must be rejected';
  exception when check_violation then null;
  end;

  begin
    update public.signal_outcomes set mfe_bps = -3 where id = 'GBPUSD:2026-12-18T09';
    raise exception 'a negative favorable excursion must be rejected';
  exception when check_violation then null;
  end;
end $$;
rollback;
