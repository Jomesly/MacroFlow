-- Disposable local database only. All fixtures roll back.
-- Requires signal-outcomes.sql, macro-snapshots.sql and trade-entry-bias.sql applied locally.
\set ON_ERROR_STOP on
begin;
do $$
declare
  v_digest text := repeat('a', 64);
  v_healthy jsonb := '[{"id":"fresh_news","passed":false},{"id":"healthy_inputs","passed":true}]';
  v_degraded jsonb := '[{"id":"fresh_news","passed":true},{"id":"healthy_inputs","passed":false}]';
  v_fn regprocedure := to_regprocedure('public.macro_bias_at_entries(text[],timestamptz[],interval)');
  v_row record;
  v_count integer;
begin
  if v_fn is null then raise exception 'macro_bias_at_entries is missing'; end if;

  -- Server-only, like the table it reads.
  if has_function_privilege('anon', v_fn, 'execute') or has_function_privilege('authenticated', v_fn, 'execute') then
    raise exception 'browser roles must not execute macro_bias_at_entries';
  end if;
  if exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = v_fn and a.grantee = 0) then
    raise exception 'public must not execute macro_bias_at_entries';
  end if;
  if not has_function_privilege('service_role', v_fn, 'execute') then
    raise exception 'service_role must execute macro_bias_at_entries';
  end if;
  if not exists (select 1 from pg_proc where oid = v_fn and 'search_path=public' = any(proconfig) and not prosecdef) then
    raise exception 'macro_bias_at_entries must pin search_path and run as its caller';
  end if;

  insert into public.macro_snapshot_inputs (digest, captured_at, forecast_version, events, context, source_health)
    values (v_digest, '2026-12-21T09:05:00Z', 'test', '[]', '{}', '{}');
  insert into public.macro_snapshots (id, symbol, captured_at, forecast_version, direction, bias_score, grade, side, checks, inputs_digest) values
    ('XAUUSD:2026-12-21T09:test',  'XAUUSD', '2026-12-21T09:05:00Z', 'test',  'bearish', -60, 'A', 'short', v_healthy, v_digest),
    ('XAUUSD:2026-12-21T10:test',  'XAUUSD', '2026-12-21T10:05:00Z', 'test',  'weakly_bullish', 35, 'none', null, v_healthy, v_digest),
    ('XAUUSD:2026-12-21T11:test',  'XAUUSD', '2026-12-21T11:05:00Z', 'test',  'bullish', 80, 'none', null, v_degraded, v_digest),
    ('GBPUSD:2026-12-21T10:test',  'GBPUSD', '2026-12-21T10:05:00Z', 'test',  'bearish', -70, 'none', null, '[]', v_digest),
    ('EURUSD:2026-12-21T10:testa', 'EURUSD', '2026-12-21T10:05:00Z', 'testa', 'bearish', -10, 'none', null, v_healthy, v_digest),
    ('EURUSD:2026-12-21T10:testb', 'EURUSD', '2026-12-21T10:05:00Z', 'testb', 'bullish', 10, 'none', null, v_healthy, v_digest);

  -- idx follows the request order, so callers can match readings to trades.
  select * into v_row from public.macro_bias_at_entries(
    array['GBPUSD', 'XAUUSD'], array['2026-12-21T01:00:00Z', '2026-12-21T10:04:59Z']::timestamptz[]);
  if v_row.idx is distinct from 2 or v_row.bias_score is distinct from -60 or v_row.grade is distinct from 'A'
    or v_row.side is distinct from 'short' or v_row.forecast_version is distinct from 'test' or v_row.inputs_healthy is distinct from true then
    raise exception 'an entry must get the latest reading before it, never a later one: %', v_row;
  end if;

  -- A snapshot captured at the entry instant was already known.
  select * into v_row from public.macro_bias_at_entries(array['XAUUSD'], array['2026-12-21T10:05:00Z']::timestamptz[]);
  if v_row.bias_score is distinct from 35 then raise exception 'a reading at the entry instant must count: %', v_row; end if;

  -- A degraded hour is reported as degraded, not replaced by an older healthy reading.
  select * into v_row from public.macro_bias_at_entries(array['XAUUSD'], array['2026-12-21T11:10:00Z']::timestamptz[]);
  if v_row.captured_at is distinct from '2026-12-21T11:05:00Z'::timestamptz or v_row.inputs_healthy is distinct from false then
    raise exception 'a degraded snapshot must be marked unhealthy: %', v_row;
  end if;
  select * into v_row from public.macro_bias_at_entries(array['GBPUSD'], array['2026-12-21T10:10:00Z']::timestamptz[]);
  if v_row.inputs_healthy is distinct from false then raise exception 'a missing health check must read as unhealthy: %', v_row; end if;

  -- The default 75 minutes covers a full hourly gap plus a late run, and no more.
  select count(*) into v_count from public.macro_bias_at_entries(
    array['XAUUSD', 'XAUUSD'], array['2026-12-21T12:20:00Z', '2026-12-21T12:20:01Z']::timestamptz[]);
  if v_count <> 1 then raise exception 'readings older than 75 minutes must be ignored, got %', v_count; end if;

  -- Equal timestamps resolve the same way every time.
  select * into v_row from public.macro_bias_at_entries(array['EURUSD'], array['2026-12-21T10:30:00Z']::timestamptz[]);
  if v_row.forecast_version is distinct from 'testb' then raise exception 'ties must resolve by id: %', v_row; end if;
end $$;
rollback;
