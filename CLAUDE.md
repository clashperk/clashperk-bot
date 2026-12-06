# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

ClashPerk is a Discord bot for Clash of Clans built with discord-hybrid-sharding. It provides clan management, player tracking, war logs, legend tracking, roster management, and automated role assignment across Discord servers.

## Common Commands

```bash
npm run deploy         # Update Discord slash commands (runs scripts/update_commands_script.ts)
npm run generate:api   # Regenerate Clash of Clans API types from Swagger
npm run submodule      # Initialize/update locales git submodule
```

## Key Technical Details

- **Constants**: feature flags, collection names and magic numbers live in `src/util/constants.ts`
- **Emojis**: unit, Town Hall and league emojis are guild emojis on dedicated emoji servers, mapped in `src/util/emojis.ts`. To add them for a game update (and use the animated slots when the static ones are full), follow [`docs/emojis.md`](docs/emojis.md).
- **Localization**: `locales/` is a git submodule (`clashperk/locales`) with 32+ language translations
- **Node**: >= 22.x, Docker uses Node 24-alpine
- **Intents**: `Guilds`, `GuildMembers`, `GuildWebhooks`, `GuildMessages`, plus the privileged `MessageContent` only when `MESSAGE_CONTENT_INTENT=true`. Set it only for a bot whose Developer Portal toggle is on (a test bot, or the main bot once Discord approves), or the login fails with `DisallowedIntents`. Without it, the bot only reads messages that mention it, so link parsing in picked channels and full transcripts need it. Links in a message that @mentions ClashPerk, and questions that start with the mention (answered by `ask`), work either way
- **Databases**: MongoDB (replica set required), Redis, Clickhouse
- **Observability**: Sentry tracing and logs, the User-Agent, Discord REST timeout diagnostics, the hot player tracer and metrics are described in [`docs/observability.md`](docs/observability.md). Always print an error with `errorStack()`, never the whole object: a Discord error holds the request body, files and the interaction token. After `showModal`, handle the submit with `createModalCollector` (`src/util/collectors.ts`), not an awaited `awaitModalSubmit`, so the span doesn't include the user filling in the form.

## Rules

- Product direction lives in the dashboard repo's roadmap: [`clashperk/clashperk-client` → `docs/roadmap.md`](https://github.com/clashperk/clashperk-client/blob/main/docs/roadmap.md). Its "API first" goal: every write (reminders, clan logs, rosters, links, settings) is moving into the API (`clashperk-backend`), and the bot will later call those endpoints instead of writing MongoDB itself. Until it switches, build new write features in the API first and keep the bot's own write logic in step with it.
- Todos, follow-ups, parked ideas and plan steps are items on the ClashPerk GitHub project (https://github.com/orgs/clashperk/projects/6): code work as an issue whose PR says `Closes #N`, the rest as draft items. Docs keep their open items for context, each linked to its issue or board item, and drop an item once it's done. This repo is public: keep server names, IPs and unreleased plans out of its issues.
- After any change to the ticket system (`src/commands/tickets/*.ts`, `src/entities/tickets.entity.ts`), always update both:
  - `docs/ticket-system.md` — developer/internal reference
  - `docs.clashperk.com/features/tickets.md` — user-facing guide (in the `docs.clashperk.com` workspace)
