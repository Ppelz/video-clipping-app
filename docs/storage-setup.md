# Storage setup guide

All video, thumbnails and exports live in one **private** S3-compatible bucket: Cloudflare R2 or
AWS S3 in production, Garage in the local stack. Browsers upload and play with short-lived signed
URLs; the web app and processor use the access key. The bucket is never public.

Key layout: `uploads/<user id>/<project id>/…` for everything belonging to a project (source video,
previews, clips, exports).

## 1. Cloudflare R2

1. Cloudflare dashboard → R2 → create a bucket (e.g. `clipping-media`). Leave public access off.
2. R2 → Manage API tokens → create a token with **Object Read & Write**, scoped to **this bucket only**.
   Note the Access Key ID, Secret Access Key and the account endpoint.
3. Variables: `S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com`, `S3_REGION=auto`,
   `S3_FORCE_PATH_STYLE=false`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`.
4. Run `pnpm storage:setup` (below).

## 2. AWS S3

1. Create a bucket in your region; **Block all public access** on; default encryption on.
2. IAM user or role with a policy limited to the bucket:
   `s3:ListBucket`, `s3:GetBucketLocation`, `s3:GetBucketCORS`, `s3:PutBucketCORS`,
   `s3:GetLifecycleConfiguration`, `s3:PutLifecycleConfiguration` on the bucket, and
   `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload`,
   `s3:ListMultipartUploadParts` on `bucket/*`. Use a separate admin identity for `storage:setup`
   if you do not want the runtime key to be able to change CORS.
3. Variables: `S3_ENDPOINT=https://s3.<region>.amazonaws.com`, `S3_REGION=<region>`,
   `S3_FORCE_PATH_STYLE=false`, plus bucket and keys.

## 3. CORS and cleanup rules: `pnpm storage:setup`

```bash
# with the web env loaded (APP_URL and S3_* set)
pnpm storage:setup
# or: docker compose -f compose.production.yaml --profile tools run --rm storage-setup
```

Safe to run again. It creates the bucket if the key may, then sets:

- **CORS**: allowed origins = `APP_URL`'s origin plus `CORS_ALLOWED_ORIGINS`; methods `GET, HEAD, PUT`;
  all request headers; `ETag` exposed (the browser needs it to finish multipart uploads); max age 1 h.
- **Lifecycle**: abort unfinished multipart uploads after 7 days.

If your provider refuses a setting through the API the script says so and exits 1; set it in the
provider's console instead. **Change `APP_URL` or add a domain → run it again.**

Verify CORS from outside the app (use your real origin):

```bash
curl -si -X OPTIONS "https://<account>.r2.cloudflarestorage.com/<bucket>/uploads/test" \
  -H "Origin: https://app.example.com" -H "Access-Control-Request-Method: PUT" | grep -i access-control
```

Expect `access-control-allow-origin: https://app.example.com`. A real upload from the browser is the final proof ([deployment.md](deployment.md) checklist, step 5).

## 4. Cleanup (nothing is kept forever by accident)

| What | Cleaned by | When |
| --- | --- | --- |
| Unfinished multipart uploads | bucket lifecycle rule | after 7 days |
| Uploads never finished | maintenance: parts, objects and record removed | after `UPLOAD_EXPIRY_HOURS` (24) |
| Deleted projects | project purge removes the whole project folder | on deletion |
| Finished export files | maintenance | after `EXPORT_RETENTION_DAYS` (30); history is kept |
| Expired preview renders | maintenance | on expiry |
| Processor working files | processor deletes each job's folder; leftovers older than 2× `IMPORT_TIMEOUT_SECONDS` removed at startup | per job / startup |
| **Orphans**: stored folders with no project record (a crash mid-delete) | `pnpm storage:orphans` | run it monthly |

Orphan sweeper:

```bash
pnpm storage:orphans                     # report only
pnpm storage:orphans --delete            # remove what the report listed
pnpm storage:orphans --min-age-hours=72  # default 48
```

A folder counts as orphaned only if no project has its id **and** every object in it is older than
the minimum age, so a new upload is never touched. Read the report before using `--delete`. It needs
`DATABASE_URL` (or `DIRECT_DATABASE_URL`) as well as the `S3_*` variables, and lists the whole
`uploads/` prefix, so on very large buckets expect it to take a while.

## 5. Backups and durability

- R2 and S3 store objects redundantly, which protects against hardware loss, **not** against deletion
  or a bug. Decide what matters: source uploads are the originals; clips and exports can be re-rendered.
- **S3**: turn on bucket **versioning** and a lifecycle rule that expires noncurrent versions after
  30 days. **R2**: check Cloudflare's current documentation for versioning and replication support
  before relying on either; if absent, copy the bucket periodically to a second provider
  (`rclone sync r2:clipping-media backup:clipping-media-copy`) from a machine with its own credentials.
- Keep the access key scoped to the bucket; rotate it by creating a new key, updating both services
  (web, processor), then deleting the old one.

## 6. Local development

`compose.yaml` runs Garage (S3-compatible) with the same `storage-setup` job, so the same code path
(signed URLs, multipart, CORS) is exercised locally. Garage returns 400 where AWS returns 403 for an
expired signed link; the app treats both as an expired link.
