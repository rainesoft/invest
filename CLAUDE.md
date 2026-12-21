# RaineInvest: instructions for Claude

Also follow `.agents/AGENTS.md` (content and market-analysis rules).

## Git branches

- Use descriptive branch names with a conventional prefix, never generic or random names (e.g. not `claude/gallant-euler-6o2v9p`).
- Format: `<type>/<short-kebab-description>`, for example `feat/invest-shared-supabase-schema`, `fix/agent-swing-ltf-status`, `docs/deploy-guide`.
- Types: `feat`, `fix`, `refactor`, `perf`, `docs`, `test`, `chore`, `ci`, `build`.
- Use the same type as the commit messages (Conventional Commits, e.g. `feat(supabase): ...`).

## Supabase

- RaineInvest runs in the shared Rainesoft project (`gllwpzoiiqajxqznwago`) in the **`invest`** schema. The Rainesoft Technology Institute owns `public`; never create or change objects there.
- Every Supabase client must use `{ db: { schema: 'invest' } }`; raw REST calls send `Accept-Profile: invest`.
- Shared objects are prefixed: `auth.users` trigger `invest_on_auth_user_created`, vault secrets `invest_*`, cron jobs `invest-*`.
- Never push `supabase/migrations_legacy_public/` to the shared project. New schema changes go in `supabase/migrations/` and touch only `invest`.

## Secrets and configuration

- GitHub is the single source of truth for every secret and setting. Sensitive values go in repo **Secrets**; non-secret config (modes, tiers, model names, flags) goes in repo **Variables**.
- The deploy workflows copy them into Supabase function secrets, Vault and Vercel (`scripts/ci/sync-function-secrets.sh`). Never set a function secret directly in the Supabase dashboard, CLI or MCP: the next deploy can overwrite it and the repo no longer describes production.
- A new setting means: read it in code, add it to `deploy-functions.yml` (`${{ vars.X || secrets.X }}` for config, `secrets.X` for secrets) and to the sync list, and document it in the README table.
- Empty values are skipped by the sync, so to switch a setting off give it an explicit "off" value (e.g. `EXECUTE_TIERS=none`) instead of deleting it.
- The repo is public: never commit, print or ask for secret values.
