# Supabase migration

The workspace now contains a broad Supabase implementation: Postgres migrations, an Edge Function API, and a Supabase Auth frontend mode. The Render/Express/SQLite backend remains the default unless the frontend's Supabase environment variables are configured. No production SQLite records have been migrated; the Supabase database is intended to start empty.

## Architecture

- Supabase Postgres stores application data. Numeric `users.id` values remain the foreign-key identity; `users.auth_user_id` links an owner to Supabase Auth.
- Supabase Auth handles owner signup email confirmation, login, and password recovery. Email delivery and OTP templates must be configured in the Supabase dashboard.
- The `api` Edge Function verifies access tokens and uses the server-only service-role key for database access. RLS is enabled on public application tables, with no direct client table policies.
- The frontend switches to Supabase only when both `REACT_APP_SUPABASE_URL` and `REACT_APP_SUPABASE_ANON_KEY` are set. Its API base defaults to `${REACT_APP_SUPABASE_URL}/functions/v1/api`; `REACT_APP_SUPABASE_API_URL` can override that base.
- The service-role key must only be configured as an Edge Function secret. Never add it to the frontend, commit it, or send it in chat.
- The admin dashboard is still the static page in `Backend/admin`. Set its `movyq-api-base` meta tag to the same public Edge Function API base before using the Supabase admin endpoints. Leave it empty to keep using `/api/admin` on the legacy backend.

## Supabase project setup

Install the Supabase CLI using its official installation instructions, create a project, then run from the repository root:

```text
supabase login
supabase link --project-ref YOUR_PROJECT_REF
supabase db push
```

Configure secrets interactively or through your local shell without committing them:

```text
supabase secrets set SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co SUPABASE_ANON_KEY=YOUR_ANON_KEY SUPABASE_SERVICE_ROLE_KEY=YOUR_SERVICE_ROLE_KEY
supabase functions deploy api
```

Optional integrations use Edge Function secrets `ANTHROPIC_API_KEY` for photo/text AI capture and `GEMINI_API_KEY` for richer insights. Capture voice parsing and deterministic insights work without those optional keys. Configure Supabase Auth's email provider, signup confirmation, recovery templates, redirect URLs, and rate limits in the dashboard. The signup and recovery screens accept six-digit OTPs: set the confirmation and recovery email templates to include `{{ .Token }}` (rather than only a confirmation link), then test delivery and verification using the configured SMTP/provider.

For the frontend, set `REACT_APP_SUPABASE_URL` and `REACT_APP_SUPABASE_ANON_KEY` in the local `.env` or deployment environment, then rebuild. Do not set these values to a service-role key. Keep both variables unset to continue using the existing `REACT_APP_API_URL` / localhost backend.

## Implemented API areas

The Edge Function dispatcher includes owner account/settings, email/Auth profile lookup, employee/team access, admin monitoring, app tracking, transactions/categories, business ledger, POS, agriculture, livestock, subscriptions, analytics/insights, capture, and report generation/storage.

Focused Deno tests cover admin authorization/config validation, spending aggregation, capture, insights, and report access. The entire function passes `deno check`; SQL migrations have **not** been executed against a live Postgres project in this workspace.

## Known boundaries before full cutover

- Production data is not transferred. Default categories and subscription plans are included in the schema migration; create the administrator through signup, then grant `users.is_admin` through a trusted SQL editor.
- Google Drive connection metadata/history is ported, but creating a database backup and uploading it to Drive is explicitly unsupported.
- Unowned legacy acaricide rows cannot be returned safely because they have no farm/animal owner relationship. Animal- and staff-linked records are scoped to their owner.
- Optional AI capture needs the relevant Edge Function secret and provider access. Photo capture returns a configuration error if no Anthropic key is set.
- Supabase email deliverability depends on the project's SMTP/provider and OTP templates; local app testing alone does not configure email sending.
- Deployment, RLS behavior, Storage behavior, SQL RPC execution, and real email verification/recovery still require a configured Supabase project and end-to-end testing.

Keep the legacy backend operational until project migrations are applied, Edge Function secrets and Auth email settings are configured, the admin meta tag and frontend environment are set, and owner/staff flows plus the required app routes have passed tests in the deployed project.
