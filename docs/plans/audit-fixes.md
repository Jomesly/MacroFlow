# MacroFlow Technical Audit Fixes (Baseline `1329ee2d`)

## Scope & Caller Map

Caller analysis across `src/`, `tests/`, and `scripts/` before editing:

- **`src/components/MarketCard.tsx`**: Rendered exclusively by `src/app/page.tsx`.
- **`src/lib/supabase.ts`**: Imported by 16 server/lib modules (`src/lib/auth-navigation.ts`, `src/app/api/journal/ingest/route.ts`, `src/lib/journal*.ts`, `src/lib/profile.ts`, `src/lib/screenshots.ts`, `src/lib/trading-accounts.ts`, `src/app/account/page.tsx`, and account/journal API routes). `src/app/login/page.tsx` and `src/app/signup/page.tsx` transitively import it via `src/app/auth/actions.ts` -> `src/lib/auth-navigation.ts`.
- **`src/lib/ingest-store.ts`**: `authenticateApiKey` and `checkIngestRateLimit` are used by `src/app/api/journal/ingest/route.ts`. `upsertEaTrades` is currently exercised only by `src/lib/__tests__/ingest-store.test.ts` (production ingest uses the `ingest_managed_journal` RPC).
- **`src/lib/api/classifier.ts`**: Used by `src/lib/api/rss.ts`, `src/lib/api/finnhub.ts`, analysis scripts, and classifier unit test suites.

---

## Fixes & Root Causes

### 1. [HIGH] Playwright UI & Accessibility Tests (`npm run test:ui`)
- **Root Cause**: UI refactors in `src/components/MarketCard.tsx` changed the card link `aria-label` from `"View ${symbol} analysis"` to `"${symbol}: ${bias}, ${strength}% strength, ... View full analysis."`, moved `.market-score` to render the bias word (`Bullish`/`Bearish`/`Neutral`), added `.market-percent` for strength magnitude, and replaced `.market-conviction` with `.market-direction`. This broke 17 selectors across `tests/e2e/ui.spec.ts`, `tests/e2e/bias-display.spec.ts`, and `tests/e2e/market-detail.spec.ts`, including blocking all 3 dashboard `AxeBuilder` checks in `prepare()`.
- **Fix**:
  - Preserve clean accessible semantics on `MarketCard.tsx` (rich `aria-label` on the card link) and add stable `data-testid` attributes where helpful without altering visual layout.
  - Update Playwright selectors and assertions in `tests/e2e/ui.spec.ts`, `tests/e2e/bias-display.spec.ts`, and `tests/e2e/market-detail.spec.ts` to match the current card structure (`.market-score` for bias word, `.market-percent` for strength, `.market-direction` for conviction label & contrast, accessible link name matching `${symbol}: ... View full analysis.`).
  - Fix any genuine WCAG violations surfaced once all `AxeBuilder` checks execute.
- **Acceptance**: `npm run test:ui` passes 35/35 tests (0 failures, 0 skipped), including all `AxeBuilder` WCAG checks.

### 2. [MEDIUM] Lazy Supabase Initialization for `/login` & `/signup`
- **Root Cause**: `src/lib/supabase.ts` throws at module evaluation time when `SUPABASE_URL` or `SUPABASE_SERVICE_ROLE_KEY` is unset. Visiting `/login` imports `src/app/auth/actions.ts` -> `src/lib/auth-navigation.ts` -> `src/lib/supabase.ts`, crashing the page with HTTP 500 in local/CI environments without Supabase secrets.
- **Fix**:
  - Lazily instantiate the service-role Supabase client on first property access via a `Proxy` wrapper around a cached `getSupabase()` helper, keeping the existing `export const supabase` API intact.
  - Preserve fail-closed behavior in `src/lib/auth.ts`, `src/lib/auth-navigation.ts`, and `src/app/api/journal/ingest/route.ts` (any actual DB/auth call when unconfigured still throws and is handled as 503).
  - Add a unit test verifying `import('@/lib/supabase')` succeeds without env vars and throws on first client access.
- **Acceptance**: `/login` and `/signup` render cleanly without Supabase env vars; both `/login` & `/signup` Playwright tests (375px and 1440px) pass with 0 axe-core violations.

### 3. [MEDIUM] GitHub Actions CI Workflow (`.github/workflows/ci.yml`)
- **Root Cause**: No CI workflow exists to enforce lint, typecheck, Vitest, production build, and Playwright UI/a11y tests on PRs and pushes.
- **Fix**: Add `.github/workflows/ci.yml` triggered on `push` and `pull_request`, running `npm ci`, `npm run lint`, `npx tsc --noEmit`, `npm test`, `npm run build`, Chromium installation, and `npm run test:ui`.
- **Acceptance**: Valid workflow YAML covering all required quality gates without requiring production secrets.

### 4. [LOW] UTF-8 Byte Length Check in Ingest Route
- **Root Cause**: `src/app/api/journal/ingest/route.ts:72` checks `text.length > INGEST_MAX_BODY_BYTES`, measuring UTF-16 code units rather than UTF-8 bytes.
- **Fix**: Replace with `Buffer.byteLength(text, 'utf8') > INGEST_MAX_BODY_BYTES`.
- **TDD & Acceptance**: Failing Vitest test with a multi-byte UTF-8 payload (`text.length <= INGEST_MAX_BODY_BYTES` but `Buffer.byteLength(text, 'utf8') > INGEST_MAX_BODY_BYTES`) returns HTTP 400 after the fix.

### 5. [LOW] Same-Batch Duplicate Counting in `upsertEaTrades`
- **Root Cause**: In `src/lib/ingest-store.ts:118-123`, `known.has(r.broker_trade_id)` never records newly seen ticket IDs into `known`, double-counting `inserted` when a batch contains duplicate `broker_trade_id` entries.
- **Fix**: Add `known.add(r.broker_trade_id)` inside the loop when counting a newly inserted ticket.
- **TDD & Acceptance**: Failing Vitest test in `src/lib/__tests__/ingest-store.test.ts` with duplicate tickets in the same batch passes after the fix.

### 6. [LOW] Tighten RSS Headline Classifier Against Personal-Finance Noise
- **Root Cause**: Personal-finance advice/estate-planning stories (e.g., *"They Move $800,000 Into a Medicaid Trust at the Market's October Peak"*) can trigger false-positive macro/risk-sentiment signals that feed into `XAUUSD` as a bullish driver.
- **Fix**: Reproduce the false positive with a failing unit test in `src/lib/__tests__/classifier.test.ts`, then surgically filter personal-finance/estate-planning advice articles in `src/lib/api/classifier.ts` without regressing legitimate macro/market headlines.
- **TDD & Acceptance**: Failing regression test passes; all existing classifier suites remain green.

---

## Verification Plan

All three commands must run fresh and exit 0:
1. `npm test` (1,121+ Vitest tests, 0 failures)
2. `npm run test:ui` (35 Playwright UI & axe-core tests, 0 failures, 0 skipped)
3. `npm run build` (clean Next.js production build)
