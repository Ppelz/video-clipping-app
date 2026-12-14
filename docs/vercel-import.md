# Importing this repository into Vercel

The repository is built and checked with the Vercel CLI's own `vercel build` (the same builder
Vercel runs) from a clean clone with default project settings. It succeeds without any
dashboard overrides. Most import failures come from project settings that differ from those
defaults, so keep them at the defaults:

| Setting (Project Settings) | Value |
| --- | --- |
| Root Directory | **empty** (the repository root). Not `apps/web`, never `apps/processor` |
| Framework Preset | **Other**. Not FastAPI, not Next.js: the root `vercel.json` sets Next.js on the `web` service |
| Build Command, Install Command, Output Directory, Development Command | **empty**, no overrides (the `web` service in `vercel.json` has its own) |
| Node.js Version | 22.x |
| Include source files outside of the Root Directory | on (the default) |

Import **one** Vercel project from this repository. Do **not** import it a second time for
`apps/processor`: the processor is a queue worker, not a web API, and it runs on your own computer
(see [personal-deployment.md](personal-deployment.md)).

## Environment variables (Production scope)

Without these the site answers `503` and lists what is missing (see
[troubleshooting.md](troubleshooting.md)):

- Required: `DATABASE_URL`, `REDIS_URL`, `APP_URL` (your `https://...vercel.app` address),
  `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`.
- Sign-in: `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`.
- Personal installation: `ALLOWED_EMAILS`, `BILLING_ENABLED=false`.
- On Vercel: `TRUST_PROXY=true`, `MAINTENANCE_IN_PROCESS=false`, `CRON_SECRET`, `APP_ENV=production`.

Check a filled-in copy first: `pnpm env:check-production path/to/file`. Variables only reach
deployments made after you add them, so redeploy afterwards.

## If the build fails

| Error | Cause | Fix |
| --- | --- | --- |
| `FASTAPI_ENTRYPOINT_NOT_FOUND`, or anything that names `tests/stub_ai_server.py` | The project builds `apps/processor` (Root Directory, or Framework Preset FastAPI) | Set the values in the table above, or delete the extra project and import the repository once |
| `No Output Directory named "public"` | Root Directory is `apps/processor` | Same |
| `500 MIDDLEWARE_INVOCATION_FAILED` (older builds) or a `503` page listing settings | Missing or malformed environment variables | Add them and redeploy |
