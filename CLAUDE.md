# HoldingsHub Development Project

## Environment
- This machine is LXC 223, `holdingshub-dev`.
- `/opt/holdingshub` is the DEVELOPMENT working repository.
- The application is a personal portfolio tracker built with Next.js 15, Supabase/Postgres and Tailwind.
- The application owner is not a professional software developer. Explain findings and proposed changes in clear language and do not assume deep software engineering knowledge.

## Critical Production Safety
- The local Supabase stack on this machine is the DEVELOPMENT database.
- Local development Supabase is available through localhost/172.16.20.223 and may be modified when development work requires it.
- The Supabase CLI is linked to the hosted `portfolio-tracker` project. Treat that hosted project as PRODUCTION.
- NEVER write to, reset, migrate, push schema changes to, or otherwise modify the linked/hosted production Supabase project unless the user explicitly authorises that specific production action.
- NEVER run destructive commands against the linked project, including `supabase db push`, a linked database reset, destructive SQL, or production data writes, without explicit approval.
- Do not copy development changes to production automatically.
- Never expose, print, commit, or copy secrets/API keys from `.env.local`.
- `.env.local` is development configuration and must remain uncommitted.
- Production HoldingsHub environments are outside the scope of normal development work and must not be modified without explicit approval.

## Current Development Baseline
- Git branch/checkpoint is based on `legacy-baseline-2026-09-11`.
- Local Supabase has been created from the production schema.
- A production DATA snapshot dated 2026-09-12 has been loaded into the local development database.
- Authentication has been configured locally and tested.
- Company logos have been tested and work locally.
- The local price streamer has been tested: Finnhub updates US prices and Yahoo updates non-US prices.
- Development helper scripts exist at:
  - `scripts/dev/dev-start.sh`
  - `scripts/dev/dev-stop.sh`
  - `scripts/dev/dev-status.sh`
- `dev-start.sh` has been tested successfully.
- A normal `npm run build` currently completes successfully, although there are existing Supabase/Edge Runtime warnings.

## Development Principles
- Understand existing behaviour before replacing it.
- Do not assume legacy code is wrong simply because it is old or untidy.
- Preserve working functionality unless a change has been agreed.
- Prefer small, understandable, testable changes.
- Do not make large-scale refactors without first proposing them.
- Do not silently change database semantics, transaction calculations, portfolio calculations, pricing behaviour or financial logic.
- Treat financial calculations and historical portfolio data as high-value logic requiring particular care.
- Before making significant changes, explain:
  1. what is wrong or could be improved,
  2. why it matters,
  3. what you propose,
  4. what could be affected.
- Use Git checkpoints for logical stages of work.
- Never commit secrets, production data dumps, `.env.local`, credentials or API keys.

## First Project Phase
The first substantial task will be a READ-ONLY audit of the existing HoldingsHub application.

During that audit:
- Inspect the application architecture, source code, scripts, configuration, Supabase schema/migrations and Git structure.
- Identify technical debt, duplicate/obsolete code, inconsistent patterns, security concerns and maintainability issues.
- Identify schema/code mismatches.
- Identify development/production assumptions embedded in the code.
- Review authentication and use of Supabase anon/service-role access.
- Review portfolio, transaction, cash, FX and pricing calculation architecture carefully.
- Review the live-price architecture and external provider dependencies.
- Investigate why the development application may not visually/behaviourally match the existing production application.
- Identify dependencies or old approaches that should eventually be modernised.
- Separate genuine defects from cosmetic/code-quality issues.
- Rank findings by risk and value.

The audit must NOT modify application code, database schema or data.

After the audit, produce a proposed phased improvement/rebase plan. Do not implement that plan until the user reviews and approves it.

## Communication
- Be concise but explain technical decisions in plain English.
- When several approaches exist, recommend one and explain why.
- Warn clearly before any action that could affect production or destroy data.
- Ask before crossing the development/production boundary.

## Broker Ingestion Initiative (agreed 2026-12-14)
An enhancement to the existing import subsystem — NOT an application redevelopment. HoldingsHub works well today.

Target state (requirements only; each implementation step needs explicit approval):
- HoldingsHub accepts original broker reports directly; manual upload and automated retrieval feed the same pipeline.
- IBKR, Trading 212 and eToro have a consistent manual import experience.
- Previously imported vs genuinely new transactions are identified automatically; year-to-date, historical and overlapping reports are safe to process.
- No manual row filtering and no manually maintained LastImportedUTC values.
- Validation, duplicate prevention, import preview and reconciliation are standardised; broker-specific transformation/accounting rules stay isolated in per-broker adapters (shared code stays broker-neutral).
- Automated retrieval: IBKR and Trading 212 only. eToro: native manual import only (automated eToro retrieval is out of scope).
- Combine the strengths of the existing importers: IBKR's validated accounting and fail-safe format checks, Trading 212's ID-based de-duplication and overlap handling, eToro's statement reconciliation controls.

Scope discipline:
- Prefer the simplest reliable solution; reuse existing functionality (import route validation/insert, accounting engine, import page).
- No speculative features, unnecessary abstraction, extra infrastructure, elaborate configuration interfaces or unrelated improvements.
- Preserve the accounting engine and existing application behaviour.
- Proportionate financial validation (permanent requirement, 2026-12-23; applies to IBKR, Trading 212 and every future integration): HoldingsHub is a personal portfolio tracker, not a forensic accounting platform. Cash balances match to the penny or cent in their own currency, and broker-side FX to the penny in base currency. Share quantities, transaction details and duplicate prevention stay exact. Full unrounded differences are recorded. Sub-penny broker rounding never pauses and is not reverse-engineered. Reconciliation stays cumulative, with no daily rebasing. Details: `docs/BROKER-INGESTION-DESIGN.md`.
- Label every proposed item **Essential** (safe and correct operation — the only items in the core plan), **Desirable** or **Out of scope** (both recorded separately and need explicit approval).

Reference material:
- Current Power Query logic (sanitised) and manual procedures: `importers/powerquery/README.md`.
- Original workbooks, unsanitised definitions, placeholder values and historical evidence: protected DEV evidence store `~/holdingshub-evidence/` (never commit its contents).
- Agreed design (approved 2026-12-16, with its decisions and safeguards): `docs/BROKER-INGESTION-DESIGN.md`.
