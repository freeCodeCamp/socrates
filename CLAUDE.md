# CLAUDE.md

Project-specific guidance. Non-obvious only. Anything derivable from `package.json` / config / source lives there, not here.

## Working with Claude

- Use the `/find-docs` skill for library/SDK/API docs. Prefer it over WebFetch / WebSearch / training data.
- Prefer CLI over MCP equivalents (e.g. `gh` over a GitHub MCP).

## Project

Socrates is freeCodeCamp's hint API. Takes a camper's code, challenge description, and failing tests; sends a prompt to Groq; returns a Socratic hint. Supports HTML, CSS, JavaScript, Python.

### `/hint` request flow

`apiKeyAuthHook` (route `onRequest`) -> `rateLimiterHook` (plugin `preHandler`) -> `normalizeHintRequest` -> `buildPrompt` -> `generateFromGroq` -> `formatHintOutput` -> response.

Non-obvious: `apiKeyAuthHook` is an `onRequest` hook registered inside `hintRoutes`; `rateLimiterHook` is a `preHandler` hook on the parent plugin that encapsulates it. Fastify runs every `onRequest` hook before any `preHandler`, so auth fires **before** the rate limiter — an unauthenticated request gets 401/403 and does NOT consume the bucket. Encapsulation keeps both hooks scoped to `/hint`. (`rateLimiterHook` = `instance.addHook` in `src/index.ts`; `apiKeyAuthHook` = `fastify.addHook('onRequest', …)` in `src/routes/hint.ts`.)

## Observability

- `src/instrument.ts` initializes Sentry and MUST stay the literal first import of `src/index.ts`. Sentry patches `http` at require time; any earlier import escapes instrumentation. Do NOT replace with `node --import ./instrument.mjs` unless you also delete the import. (Invariant V1.)
- Handlers/hooks: `request.log` (child logger, `reqId` auto-bound). Module scope: `rootLogger`. Library code takes the structural `Logger` type from `src/config/logger.ts` instead of importing pino.
- **Pino argument order is object-first** (opposite of winston): `logger.info({ foo: 1 }, 'msg')`.
- **Use `{ err }` as the key.** Pino's err serializer only fires on the literal key `err`; `{ error: ... }` silently dumps unserialized.
- Sentry Logs ships `error` + `fatal` only; warn-level ops signals stay in pino stdout. Sentry traces skip `/health`, `/health/version` and `/health/ready` (probe quota).
- `/health/ready` fails on Redis only: a Groq outage must not mark good servers bad. The container health check stays on `/health`: Swarm kills a task that fails it, so a Redis fault there would become a restart loop.
- **Graceful shutdown flushes Sentry.** Every exit path must `await Sentry.close(2000)` before `process.exit`. Safe no-op when no `SENTRY_DSN`. (Invariant V4.)
- **`/hint` body NOT in Sentry** — `sendDefaultPii: false` gates request-body capture (verified 2026-06-30, SOCRATES-API-3: method+URL only, no `request.data`). `beforeSend` body-scrub is dead. Only learner-content path = `includeLocalVariables: true` (stack locals). Capturing the body needs `sendDefaultPii: true` + `maxRequestBodySize`.
- **`X-API-Key` reaches Sentry but arrives `[Filtered]`** (verified 2026-06-05, SOCRATES-API-2). Protection = Sentry's default server-side Data Scrubbing (SaaS org setting — don't disable "Use Default Scrubbers"); local layer = pino `redact` paths in `src/config/logger.ts`. SDK v11 flips header capture to opt-in.
- `BUILD_VERSION` = `dev-<git-short-sha>` in dev (`dev` script wrapper), Docker ARG in prod (`deploy-api.yml` `tagname=<sha>-<yyyymmdd>-<hhmm>`). Tags Sentry `release`, appears as `build` in every log line.
- Boot logs the Sentry init decision (`Sentry initialized` / `Sentry disabled (no DSN)`) — one `docker logs` line confirms whether the SDK transmits. Don't make init silent again.
- `GET /debug/sentry` is a keep-around Sentry pipeline smoke test: logs an error + throws a deliberate 500 (tagged `smoke_test=true`). The throw is intentional — don't "fix" it. GET (not POST) so an empty-body request can't be rejected by the JSON body parser before the handler runs.
- **All `/debug/*` routes are gated behind `DEBUG_SOCRATES=true`** (off by default). When off, the plugin registers nothing — routes 404, indistinguishable from nonexistent. Flag state appears as `debugEndpoints` in the `boot config` log line.
- `GET /debug/config` response schema is `additionalProperties: false` on purpose — the allowlist that keeps secrets out even if the handler regresses. Don't loosen it.

### Build + deploy (CI)

Operator walkthrough — scripts, release steps, source maps, required secrets — lives in [docs/README.md](./docs/README.md). Non-obvious invariants only here:

- One workflow, `deploy-api.yml` (`CD - Deploy - API`): `workflow_dispatch`, NO environment input. **The branch you dispatch from is the environment** (`setup-jobs` reads `github.ref_name`): `prod-current` → `site_tld=org` + `tgt_env_short=prd`; any other branch → `site_tld=dev` + `tgt_env_short=stg`. Its deploy job is limited by the environment: `stg-socrates` to `main` and `prod-staging`, `prd-socrates` to `prod-current`. Only that job moves `latest`; the build pushes the versioned tag. See [docs/README.md](./docs/README.md). DX: ship staging = dispatch from `prod-staging`; ship prod = fast-forward `prod-staging` → `prod-current`, dispatch from `prod-current`.
- The deploy job ends with a version, readiness and real hint check on the environment it deployed. Its host comes from `site_tld` and its key from the environment secret `SOCRATES_API_KEY`; keep both without an input, and keep it off pull requests. The concurrency group is keyed on the environment, so two branches cannot deploy staging together.
- Two deliberate vocabularies — DO NOT conflate:
  - **`tgt_env_short` = `stg` / `prd`** → swarm stack name (`<short>-socrates`), deploy hook (`run-gantry-stg`, or `run-gantry` with a service filter for prd), GitHub deployment environment, Tailscale CI hostname.
  - **`site_tld` = `dev` / `org`** → DOCR image namespace AND the **Sentry environment** (= app's `SENTRY_ENVIRONMENT` = `DEPLOYMENT_ENV` in the swarm stack). **Sentry environments are `dev`/`org`, never `stg`/`prd`.**
- `NODE_ENV` is `production` on BOTH stg and prd. Never the stg/prd discriminator — `site_tld` / `tgt_env_short` are.
- Prod image strips `*.map` from `dist/` in the Docker build stage (V5) — source maps live only in Sentry, never in the running container. Release plumbing is gated on `SENTRY_AUTH_TOKEN`, so fork PRs and tokenless dispatches stay green.

## Gotchas

- **`pnpm run build` must copy the Lua script** (the `build` script in `package.json` does it). `src/lib/rateLimiter.ts` reads `token_bucket.lua` from disk at startup; dropping the copy silently breaks rate limiting in production.
- **`formatHintOutput` escapes; it must not parse HTML.** An HTML parser (it used `sanitize-html`) deletes what it does not model — doctypes, comments, attributes — so hints lost text. Only `<code>` stays live, without attributes.
- **API key auth skipped outside production/staging.** `apiKeyAuthHook` short-circuits for any other `NODE_ENV`.
- **`POST /hint` skips the Cloudflare managed WAF** (zone `freecodecamp.org`, skip rule `socrates-hint-skip-managed`). Camper code trips body signatures (`<script>`, Log4j `${…}`) and the edge 403'd real hints (API-FASTIFY-5F/-5K). Compensating edge rule `socrates-hint-require-api-key` returns the app's 401 JSON when `x-api-key` is absent. Both rules share one host + path + method predicate — change them together. A `/hint` 403 with no Socrates transaction came from the edge: check Cloudflare firewall events, not app logs. Staging (`freecodecamp.dev`) has no managed WAF.
- **Per-challenge model override.** `groqClient.ts` reads `GROQ_MODEL_<TYPE>` env vars via dynamic `process.env` lookup (not in `env.ts`), falling back to `GROQ_MODEL`.
- **Groq has an in-memory circuit breaker + fallback hint.** After `MODEL_CB_FAILURES` failures the breaker opens for `MODEL_CB_COOLDOWN_MS`; `/hint` returns a canned fallback with `model_used: "fallback"`. Intentional — don't "fix" it by throwing.
- **Transient Groq failures MUST NOT escape as unhandled errors** (root cause of SOCRATES-API-3/-4). `makeGroqApiCall` throws `ModelUnavailableError` after exhausting retries on a _retryable_ error (timeout / 5xx / 429 / network); `/hint`'s catch maps `ModelUnavailableError` → the graceful fallback. Only _non-retryable_ Groq errors (auth, 4xx) surface to the error handler → Sentry `handled:no` (a real bug you want to see). Do NOT revert the exhausted-retry path to `throw finalError` — that reintroduces the unhandled-500 class. The exhausted-retry summary logs at `warn` (stdout only), never `error` (which ships to Sentry Logs).
