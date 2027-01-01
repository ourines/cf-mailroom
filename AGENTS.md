# Working agreement

- One issue = one worktree = one PR. Keep changes small and prefer existing tools and bindings.
- Default to local checks and private data. Get explicit approval under `must-ask.md` before any manual or automatic remote deployment or remote D1 migration.
- Keep remote D1 migrations separate from routine deployments. Avoid `npm run deploy` while it chains both operations.

## Entry points

- `src/worker/index.ts` handles requests, inbound email and queue batches. `src/client/` contains the web UI.
- `wrangler.jsonc` configures production. `wrangler.dev.jsonc` and `src/worker/dev.ts` are local only.
- `scripts/deploy.mjs` handles Worker uploads and push notification keys.

## Cloudflare billing and safety

- Zero Cron. Omit `triggers.crons` and never define a `scheduled` handler. No Durable Objects.
- Give every Queue consumer an integer `max_retries` from 1 to 5 and a non-empty `dead_letter_queue`.
- Store original emails and attachments only in the private R2 bucket bound as `RAW`.
- Keep production on `src/worker/index.ts` with `preview_urls` set to `false`. Never load the dev entry or dev config in production.
- Keep these checks in `tests/cloudflare-guardrails.test.mjs`.

## Local verification

- Set up local D1 with `npm run db:migrate:local && npm run db:seed:local`.
- Run `npm run check && npm test && npm run build` before opening a PR.
- `npm test` runs `node --test --experimental-strip-types tests/*.test.mjs`. Avoid enums and parameter properties in modules loaded by tests.
- For UI work, run `npx vite --port <free-port>`. Local dev has no `AI` binding. Mock browser `fetch` to check successful drafts.

## Review and merge

1. Record the full HEAD SHA, verification commands and results in the PR.
2. Require a passing non-author review by a different model on the Mac mini for that SHA.
3. Squash merge with `--match-head-commit <full-sha>` using the reviewed SHA.
4. Immediately after merge, remove the issue worktree and its build artifacts.

## Shared rules

See `/home/box/agent-data/shared-context/SOFTWARE-FACTORY-RULES.md` for workflow, `must-ask.md` for approvals, `decisions.md` for project decisions and `AGENT-MODEL-DISPATCH-RULES.md` for reviewer selection.
