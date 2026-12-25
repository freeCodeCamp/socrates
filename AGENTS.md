# AGENTS.md

The operator guide is `docs/README.md`. When a change alters a script, a setting or a deploy step, update the guide in the same commit.

- Keep the API key check before the rate limiter: a request with a bad key must not use up a learner's limit.
- Log a failure that the app recovers from at `warn`. `error` and `fatal` also go to Sentry.
- Keep `/health/ready` on Redis only: a Groq outage must not mark good servers as bad.
- Keep the container health check on `/health`. Swarm kills a task that fails it, so a Redis fault would become a restart loop.
- Keep the `/hint` request body in Sentry traces and errors, and the local variables in errors. It is on purpose: they help to debug a failed hint and to find prompt injection.
- In Sentry, production is the environment `org` and staging is `dev`. `NODE_ENV` is `production` in both.
- In the deploy check of `deploy-api.yml`, take the host from the branch and the key from the environment. An input for either could send a key to the wrong host.

## Cloudflare

- In production, the managed firewall skips `POST /hint` (rule `socrates-hint-skip-managed`), because learner code looks like an attack. The rule `socrates-hint-require-api-key` refuses a request with no key. Both match the same host, path and method: change them together.
- When `/hint` returns a 403 and Sentry has no trace of it, read the Cloudflare firewall events: the request did not reach the app.
