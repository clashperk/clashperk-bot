# Observability

How the bot reports errors, logs, traces and metrics. The rules that always apply are in the root `CLAUDE.md`.

## Sentry

Sentry for errors, PostHog + Mixpanel for analytics. Sentry is preloaded with `--import ./dist/src/instrument.js` (in `NODE_OPTIONS` in the image, so forked clusters get it too), which Mongo spans need. Commands are traced at 100%, and HTTP/DB child spans are kept on 10% of them (`CHILD_SPAN_RATE`). Any other trace is dropped, such as DB or HTTP work a command started without awaiting that ended after the command's trace was sent. After `showModal`, handle the submit with `createModalCollector` (`src/util/collectors.ts`), not an awaited `awaitModalSubmit`, so the span doesn't include the user filling in the form. `beforeBreadcrumb` and `beforeSendSpan` replace webhook and interaction tokens in URLs with `[token]`: discord.js sends through undici, which `httpIntegration({ breadcrumbs: false })` doesn't cover.

## Sentry Logs

Project `clashperk_bot`, kept 30 days. `Logger` (`src/util/logger.ts`) sends every `info`, `log`, `warn` and `error` line, with `label` and `cluster` attributes. `debug` stays on the console (CoC API 4xx and retries, autocomplete timings). Pick the level by what the reader should do: `error` for a failure someone should look at, `warn` for a transient one (CoC API 5xx, gateway timeouts), `debug` for expected outcomes (bad tags, the `estimate-rank` 404). Print an error with `errorStack()`, never the whole object: a Discord error holds the request body, files and the interaction token.

## User-Agent

`src/util/user-agent.ts`: requests to the CoC API proxy and to the API (`INTERNAL_API_BASE_URL`) send `clashperk/bot/<version>/<cluster>`, plus ` (<application id>)` once the bot has logged in, so Cloudflare logs show which bot and cluster sent them.

## Discord REST timeouts

`src/util/rest-diagnostics.ts`: every Discord request goes through `diagnoseRequests`, a wrapper around discord.js's `makeRequest`. When one hits discord.js's 15 s timeout, it logs a `warn` (label `DISCORD_REST`) with the route (ids and tokens replaced), the try, where it stopped (waiting for a connection, sending, sent with no response), whether the connection was new or reused and how long it sat idle, the interaction's age when sent, other requests in flight and the max event-loop lag. A second line gives how the retry ended, with the Discord error code. It reads undici's diagnostics channels, so nothing extra is sent.

## Hot player tracer

`src/struct/hot-player-tracer.ts`: with the `hot-player-trace` feature flag on (a `FeatureFlags` document with `enabled: true`, read live through a change stream), `ClashClient.getPlayer` counts fetches per tag and cluster over 10 minutes. From the 5th fetch (or a 2nd in the same second) it records the caller's `src/` frames. A tag fetched 20+ times in the window, or 5+ times in one second, goes to Sentry as a warning with its top call sites. Turn the flag off to stop it, no deploy needed.

## Metrics

`src/util/metrics.ts`: each cluster pushes to VictoriaMetrics every 30s, with `job=bot` and `cluster=<id>`:

- Node defaults
- `discord_interaction_age_seconds`: age when received
- `discord_interaction_response_age_seconds{type,outcome}`: age when Discord answers our first response (`outcome="unknown"` is a 10062)
- `discord_command_responses_total{command,result}`: per slash/context command, `ok`, `slow` after 2 s, `unknown` or `error` (a counter to keep series low)
- `discord_interaction_reply_age_seconds{type}` and `discord_command_reply_seconds_total{command}` (sum, for a per-command mean): when the reply is visible, the first edit or follow-up after a defer

Off unless `METRICS_PUSH_URL` is set. Then `METRICS_PUSH_USER` / `METRICS_PUSH_PASSWORD` are required.
