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
