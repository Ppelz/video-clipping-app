# Database setup guide

PostgreSQL holds users, projects, analyses, clips, exports, plans and the usage ledger. Prisma 7
(`@prisma/adapter-pg`, the `pg` driver) is the only client. Schema: [database.md](database.md).

## 1. Choose and create the database

Any managed PostgreSQL 15 or newer works (Neon, Supabase Database, AWS RDS, Railway, Render, …; the
local stack runs 17). Needs: TLS, automated backups with point-in-time recovery if offered, and a
connection limit you know. Create one database and one login that **owns** it (it must be able to
create tables for migrations). Avoid using the provider's superuser for the app.

## 2. Connection strings

| Variable | Use | Which address |
| --- | --- | --- |
| `DATABASE_URL` | the running app | pooled address is fine |
| `DIRECT_DATABASE_URL` | migrations, `pg_dump`, `storage:orphans` | **direct** address (not a transaction pooler) |

Add `?sslmode=require` to both. URL-encode special characters in the password. If your provider has
no pooler, set only `DATABASE_URL`; migrations then use it too (`prisma.config.ts`).

## 3. Connection pooling

- The app keeps a pool per server process: `DATABASE_POOL_MAX` (default 10), idle timeout
  `DATABASE_POOL_IDLE_MS` (30 s), connect timeout 5 s, and `DATABASE_STATEMENT_TIMEOUT_MS` (30 s;
  `0` disables).
- **Budget**: `DATABASE_POOL_MAX × concurrent server processes` must stay below the database's
  connection limit, leaving room for migrations and backups. A container deployment has few
  long-lived processes (10 is fine). **Vercel** runs many short-lived instances at once: use 2 to 5,
  and prefer the provider's pooled address (PgBouncer, Neon pooler, Supabase pooler).
- Behind a transaction-mode pooler, run migrations through `DIRECT_DATABASE_URL`. Whether the Prisma
  driver adapter works through a particular pooler's transaction mode **has not been tested here**;
  if you see "prepared statement" errors, use the provider's session-mode address or reduce to the
  direct address with a small pool.
- Watch connection counts for the first week; raise or lower `DATABASE_POOL_MAX` accordingly.

## 4. Migrations

Forward-only. The history is in `apps/web/prisma/migrations`.

```bash
# from a trusted machine or CI, with DIRECT_DATABASE_URL (or DATABASE_URL) in the environment
pnpm db:deploy
```

or, with Docker: `docker compose -f compose.production.yaml --profile tools run --rm migrate`
(runs `prisma migrate deploy` inside the `migrate` image target, reading `infrastructure/env/web.env`).

Rules:

- Run migrations **before** the code that needs them, never from the Vercel build and never from
  several places at once. Migrations take an advisory lock, so a second run waits instead of
  colliding, but there is no reason to rely on that.
- Take a backup first (below). There is no down migration.
- `migrate deploy` never creates or resets databases and never drops data on its own. Do not run
  `prisma migrate dev` or `migrate reset` against production.
- After the first migration, create the plans: `pnpm billing:sync-plans` (see [billing.md](billing.md)).

## 5. Backups

Use two layers.

1. **The provider's automated backups and point-in-time recovery.** Turn them on, note the retention
   period, and note how to restore (usually into a new instance). This is your main protection.
2. **Your own logical dumps**, so a copy exists outside the provider:

   ```bash
   DIRECT_DATABASE_URL=postgresql://... BACKUP_DIR=/var/backups/clipping \
     infrastructure/backup/pg-backup.sh
   ```

   It writes `clipping-<UTC time>.dump` (custom format) and a `.sha256`, checks the dump can be read
   back, and deletes dumps older than `BACKUP_RETENTION_DAYS` (default 14). It exits non-zero on any
   failure and leaves no partial file. `pg_dump` must be the same major version as the server or
   newer. Run it daily from cron, for example `17 3 * * * /opt/clipping/infrastructure/backup/pg-backup.sh`,
   alert on a non-zero exit, and **copy the files off the machine** (`rclone`, `aws s3 cp`, to a
   bucket in a different account or provider). The script does not upload; an offsite copy is yours to arrange.

3. **Restore test**, at least monthly and after any change to the backup setup:

   ```bash
   ADMIN_DATABASE_URL=postgresql://admin@host/postgres \
     infrastructure/backup/pg-restore-test.sh /var/backups/clipping/clipping-<time>.dump
   ```

   It verifies the checksum, restores into a throwaway `clipping_restore_test_*` database, checks the
   tables and applied migrations, then drops it. It prints `Restore OK: … tables, … migrations, … users.`

**Restoring for real**: create an empty database, `pg_restore --no-owner --no-acl --dbname=<url> <dump>`,
point `DATABASE_URL` at it, then run the migrations (a restore of an older dump needs newer migrations applied).

**What a database restore does not bring back**: video files (bucket, see [storage-setup.md](storage-setup.md)),
queued jobs (Redis), and Supabase users (they live in Supabase Auth; the `users` table here holds the
profile keyed to the Supabase user id; back up Supabase too).

## 6. Redis (the other stateful store)

Redis holds the queue, rate-limit counters, locks and heartbeats. It does **not** hold anything that
cannot be recreated from PostgreSQL and the bucket, but losing it drops queued and running jobs.

- Required: password, TLS (`rediss://`), **`maxmemory-policy noeviction`** (BullMQ breaks if keys are evicted).
- Turn on persistence at the provider (AOF or equivalent) so a restart does not empty the queue.
- If Redis is lost: projects whose jobs vanished stay in `PROCESSING`/`IMPORTING`. The maintenance
  pass re-checks them; whether it can recover every such case **has not been tested**. Plan to
  retry affected projects by hand and to tell users.
- Size: a few hundred MB is ample; memory grows with queued jobs and the 24 h / 7 day job history.

## 7. Verify

- `GET /api/health/ready` shows `database: up`.
- `pnpm db:deploy` on the already-migrated database reports "No pending migrations".
- A backup and a restore test both succeed.
