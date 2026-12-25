-- MacroFlow bias at trade entry: read-only lookup over the hourly macro_snapshots log.
-- Adds one function. No new table, index, trigger or schedule, and no data is changed.
-- Apply after supabase/macro-snapshots.sql. Rerunnable. Until it is applied, the journal
-- shows no bias at entry and everything else works as before.
-- To undo: drop function public.macro_bias_at_entries(text[], timestamptz[], interval);
--
-- Readings go back as far as the log does: the hosted macroflow-snapshots-prune job keeps 90 days.
begin;

-- For each (symbol, entry time) pair, the latest snapshot at or before the entry and no older
-- than p_max_age. No row means no reading. Snapshots are hourly, so 75 minutes covers a full
-- gap plus a late run. A degraded hour is returned with inputs_healthy = false rather than
-- replaced by an older healthy one: it is what the dashboard knew at that moment.
create or replace function public.macro_bias_at_entries(
  p_symbols text[],
  p_times   timestamptz[],
  p_max_age interval default interval '75 minutes'
)
returns table (
  idx              integer,
  captured_at      timestamptz,
  forecast_version text,
  direction        text,
  bias_score       integer,
  grade            text,
  side             text,
  inputs_healthy   boolean
)
language sql
stable
set search_path = public
as $$
  select e.idx::integer, s.captured_at, s.forecast_version, s.direction, s.bias_score, s.grade, s.side, s.inputs_healthy
  from unnest(p_symbols, p_times) with ordinality as e(symbol, entry_at, idx)
  cross join lateral (
    select m.captured_at, m.forecast_version, m.direction, m.bias_score, m.grade, m.side,
      m.checks @> '[{"id": "healthy_inputs", "passed": true}]'::jsonb as inputs_healthy
    from macro_snapshots m
    where m.symbol = e.symbol
      and m.captured_at <= e.entry_at
      and m.captured_at >= e.entry_at - p_max_age
    order by m.captured_at desc, m.id desc
    limit 1
  ) s
  order by e.idx;
$$;

revoke all on function public.macro_bias_at_entries(text[], timestamptz[], interval) from public, anon, authenticated;
grant execute on function public.macro_bias_at_entries(text[], timestamptz[], interval) to service_role;

notify pgrst, 'reload schema';
commit;
