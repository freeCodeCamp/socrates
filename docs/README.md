# Socrates — Operator Guide

Internal documentation for running, building, and deploying Socrates. Public intro and API surface live in the [top-level README](../README.md).

## Contents

- [Development](#development)
- [Scripts](#scripts)
- [Environment variables](#environment-variables)
- [Observability](#observability)
- [Releases and source maps (CI)](#releases-and-source-maps-ci)
- [Required GitHub Actions secrets](#required-github-actions-secrets)

## Development

Requires Node.js 26+, pnpm 12, and Redis.

```bash
pnpm install
cp .env.example .env
pnpm run dev
```

Local Redis:

```bash
docker compose up -d redis
```

Full stack (Redis + app):

```bash
docker compose up -d
```

`podman compose` is a drop-in replacement.

## Scripts

```bash
pnpm run dev           # Dev server with hot reload (nodemon)
pnpm run build         # Compile TypeScript and copy Lua scripts to dist/
pnpm run start         # Run production build
pnpm run test          # Run tests (Vitest)
pnpm run test:watch    # Run tests in watch mode
pnpm run typecheck     # Type-check without emitting
pnpm run lint          # Lint with oxlint
pnpm run format        # Format with Prettier
pnpm run check         # oxlint + prettier --check
pnpm run test:manual   # Smoke tests against a running server
pnpm run generate-api-key
```

## Environment variables

| Variable         | Purpose                      | Default                  |
| ---------------- | ---------------------------- | ------------------------ |
| `PORT`           | Server port                  | 3001                     |
| `NODE_ENV`       | App environment              | development              |
| `API_KEY`        | Auth key for `/hint`         | --                       |
| `GROQ_API_KEY`   | Groq API key                 | --                       |
| `REDIS_URL`      | Redis connection URL         | `redis://localhost:6379` |
| `PER_USER_LIMIT` | Requests per user per minute | 10                       |
| `GLOBAL_LIMIT`   | Global requests per minute   | 1000                     |

See `.env.example` for the full list, including model and circuit-breaker settings.

## Observability

Errors and traces ship to [Sentry](https://sentry.io). Initialization lives in `src/instrument.ts` and must stay the literal first import of `src/index.ts`.

Runtime opt-out: leave `SENTRY_DSN` unset. The SDK skips `init()` entirely; local dev and tests get no Sentry chatter.

If `SENTRY_DSN` is set, also set `SENTRY_ENVIRONMENT` and `SENTRY_TRACES_SAMPLE_RATE`. The app does not start without them.

What ships:

- **Errors** — Fastify error handler + process-level handlers (SIGINT, SIGTERM, uncaughtException) flush the queue via `Sentry.close(2000)` before exit so no events are dropped on shutdown. On SIGINT and SIGTERM, the flush also runs when the app fails to close, and the process exits even when the flush fails.
- **Traces** — automatic HTTP / Fastify spans, sampled at `SENTRY_TRACES_SAMPLE_RATE`. `/health`, `/health/version` and `/health/ready` are sampled at 0 to avoid burning quota on health checks and LB probes.
- **Logs** — pino `error` and `fatal` lines are mirrored to Sentry Logs via `Sentry.pinoIntegration`. `warn` and below stay in stdout only.
- **Runtime metrics** — memory, CPU, event-loop delay, and process uptime are pushed at the SDK default 30 s interval via `nodeRuntimeMetricsIntegration`.
- **Hint metrics** — `socrates.hint` counts each `POST /hint` that reaches the handler, with `outcome` = `success`, `fallback` or `error`. An invalid input or a prompt that is too long is not counted. A fallback also logs one `warn` line.
- **Rate limiter metric** — `socrates.rate_limiter_fail_open` counts each request that passes because the rate limiter failed.
- **Local variables** — captured into stack frames (`includeLocalVariables: true`) for faster crash triage.
- **Boot log** — at startup the app logs `Sentry initialized` (with `release` + `environment`) or `Sentry disabled (no DSN)`, so a single `docker logs` line confirms whether the SDK is transmitting.
- **Server-side scrubbing** — keep Sentry's "Use Default Scrubbers" setting on. The app's `beforeSend` filters credential headers on error events only. The setting also covers what `beforeSend` does not see, such as traces.

### Smoke test

`GET /debug/sentry` deliberately logs an error and throws a 500 to exercise the full error + log pipeline end to end. Auth-gated (`X-API-Key` when `NODE_ENV` is `production` or `staging`); events are tagged `smoke_test=true` so alerts can exclude them. Use it after a deploy to confirm Issues + Logs land on the dashboard:

1. Set `DEBUG_SOCRATES=true` in the environment of the app. Without it, the `/debug/*` routes return 404.
2. Run the request:

```bash
curl -H "X-API-Key: $API_KEY" https://<host>/debug/sentry
```

A `500` is the expected result — that is the test.

## Releases and source maps (CI)

`deploy-api.yml` is the single CD workflow — one dispatch builds, pushes, and deploys. The target environment is the **branch you dispatch from**: `prod-current` → prd (registry tld `org`), any other branch → stg (`dev`). No environment dropdown. The `stg-socrates` environment runs the deploy job only for `main` and `prod-staging`, and `prd-socrates` only for `prod-current`. The build job has no environment and pushes only the versioned tag. The deploy job moves `latest` to that image, so a build reaches `latest` only when its environment lets the deploy job run. One stg run goes at a time, from any branch: a new run cancels a stg run that still waits its turn.

1. To ship stg, dispatch from `prod-staging`.
2. To ship prd, fast-forward `prod-current` to `prod-staging`, then dispatch from `prod-current`.

Release and source maps are one step on the runner, before the Docker build, via `getsentry/action-release` (SHA-pinned). It creates the release, injects debug IDs, uploads maps from `./dist`, associates commits (`set_commits: auto`), and finalizes. `pnpm run build` runs on the runner only to emit the maps:

```
getsentry/action-release@<sha>   # release + sourcemaps + set_commits + finalize
```

The runtime image strips `*.map` from `dist/` in the Docker build stage — maps are uploaded only to Sentry, never shipped in the container.

After the Gantry webhook rolls the swarm services, the deploy job adds a deploy marker:

```
sentry-cli deploys new -e $DEPLOY_ENV -r $BUILD_VERSION   # DEPLOY_ENV = dev | org
```

The Sentry environment is the registry tld (`dev`/`org`), matching the running app's `SENTRY_ENVIRONMENT` — not the `stg`/`prd` stack label.

## Deploy check

After the deploy marker, the deploy job checks the environment that it deployed. It does not run on pull requests.

1. Version: `/health/version` shows the new build on 30 requests in a row, within 3 minutes. This is a backup to the Gantry result.
2. Readiness: `/health/ready` answers `200` on 30 requests.
3. Hint: `POST /hint` with the request of test cases `01` and `09` (`userId` = `deploy-check`). Each answer must be `200`, with `X-Model-Available: true` and a non-empty `hint`. A redirect fails the check.

The host comes from the branch: `socrates.freecodecamp.dev` for stg, `socrates.freecodecamp.org` for prd. A red check does not roll back the deploy.

## Required GitHub Actions secrets

Set these as repository (or organization) secrets on `freeCodeCamp/socrates`:

| Secret              | Purpose                                                   | Scope        |
| ------------------- | --------------------------------------------------------- | ------------ |
| `SENTRY_AUTH_TOKEN` | API token with `project:releases` + `project:write` perms | build+deploy |
| `SENTRY_ORG`        | Sentry org slug                                           | build+deploy |
| `SENTRY_PROJECT`    | Sentry project slug for the socrates app                  | build+deploy |

Create the token at `https://sentry.io/settings/account/api/auth-tokens/` (or org-level at `https://sentry.io/settings/<org>/auth-tokens/`). Scope it to the socrates project only.

Set these secrets on the repository:

| Secret                      | Scope      |
| --------------------------- | ---------- |
| `DIGITALOCEAN_ACCESS_TOKEN` | repository |
| `DOCR_NAME`                 | repository |

Set these secrets in each of the `stg-socrates` and `prd-socrates` environments:

- `WEBHOOK_HOST`
- `WEBHOOK_SECRET`
- `SOCRATES_API_KEY`: the `API_KEY` of the app in that environment. The deploy check uses it. After a change of `API_KEY`, change this secret too. Never set it on the repository or the organization: an environment without its own key would then use that one.

Set these variables in each of the same environments. They come from the Tailscale OIDC trust credential of the environment, with the subject `repo:freeCodeCamp/socrates:environment:<env>` and the tag `tag:ci`:

- `TS_WIF_CLIENT_ID`
- `TS_WIF_AUDIENCE`

All Sentry CI steps are gated on `env.SENTRY_AUTH_TOKEN != ''` — a manual dispatch without the secret stays green and skips the release steps.
