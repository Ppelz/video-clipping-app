-- CreateEnum
CREATE TYPE "payment_status" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED');

-- Rename the tiers in place: nothing is converted, so existing rows keep their meaning.
ALTER TYPE "plan_tier" RENAME VALUE 'CREATOR' TO 'PRO';
ALTER TYPE "plan_tier" RENAME VALUE 'STUDIO' TO 'BUSINESS';

-- AlterEnum
ALTER TYPE "usage_kind" ADD VALUE 'CLIP_SUGGESTED';
ALTER TYPE "usage_kind" ADD VALUE 'RENDER';
ALTER TYPE "usage_kind" ADD VALUE 'EXPORT';

-- AlterTable
ALTER TABLE "subscriptions" ADD COLUMN     "authorization_code" TEXT,
ADD COLUMN     "cancel_at_period_end" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "current_period_start" TIMESTAMPTZ(3),
ADD COLUMN     "last_payment_failed_at" TIMESTAMPTZ(3),
ADD COLUMN     "pending_email_token" TEXT,
ADD COLUMN     "pending_plan" "plan_tier",
ADD COLUMN     "pending_subscription_id" TEXT,
ADD COLUMN     "provider_email_token" TEXT,
ADD COLUMN     "superseded_email_token" TEXT,
ADD COLUMN     "superseded_subscription_id" TEXT;

-- CreateTable
CREATE TABLE "plans" (
    "tier" "plan_tier" NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "price_minor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'NGN',
    "interval" TEXT NOT NULL DEFAULT 'monthly',
    "paystack_plan_code" TEXT,
    "limits" JSONB NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plans_pkey" PRIMARY KEY ("tier")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "plan" "plan_tier" NOT NULL,
    "kind" TEXT NOT NULL,
    "status" "payment_status" NOT NULL DEFAULT 'PENDING',
    "amount_minor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "channel" TEXT,
    "failure_reason" TEXT,
    "provider_transaction_id" TEXT,
    "paid_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_events" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "event_key" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "outcome" TEXT,
    "error" TEXT,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "billing_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "plans_paystack_plan_code_key" ON "plans"("paystack_plan_code");

-- CreateIndex
CREATE UNIQUE INDEX "payments_reference_key" ON "payments"("reference");

-- CreateIndex
CREATE INDEX "payments_user_id_created_at_idx" ON "payments"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "billing_events_event_key_key" ON "billing_events"("event_key");

-- CreateIndex
CREATE INDEX "billing_events_received_at_idx" ON "billing_events"("received_at");

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The plans, with starting prices and limits. Edit these rows to change a plan (docs/billing.md).
-- Prices are placeholders: set your own before charging anyone.
INSERT INTO "plans" ("tier", "name", "description", "price_minor", "currency", "interval", "limits", "sort_order") VALUES
  ('FREE', 'Free', 'Try the whole flow on a few short videos.', 0, 'NGN', 'monthly', '{"maxProjects":3,"maxVideoMinutes":20,"monthlyUploadMinutes":30,"monthlyProcessedMinutes":30,"monthlyAnalyses":5,"monthlyAiClips":20,"monthlyRenders":20,"monthlyExports":5,"storageBytes":2147483648,"maxClipsPerExport":3,"maxExportResolution":"720p","captionCustomization":false,"advancedEditing":false,"priority":10}'::jsonb, 0),
  ('PRO', 'Pro', 'For creators who publish every week.', 1500000, 'NGN', 'monthly', '{"maxProjects":30,"maxVideoMinutes":120,"monthlyUploadMinutes":600,"monthlyProcessedMinutes":600,"monthlyAnalyses":100,"monthlyAiClips":600,"monthlyRenders":600,"monthlyExports":200,"storageBytes":53687091200,"maxClipsPerExport":20,"maxExportResolution":"1080p","captionCustomization":true,"advancedEditing":false,"priority":5}'::jsonb, 1),
  ('BUSINESS', 'Business', 'For teams and channels with a large back catalogue.', 4500000, 'NGN', 'monthly', '{"maxProjects":200,"maxVideoMinutes":240,"monthlyUploadMinutes":3000,"monthlyProcessedMinutes":3000,"monthlyAnalyses":600,"monthlyAiClips":3000,"monthlyRenders":3000,"monthlyExports":1500,"storageBytes":536870912000,"maxClipsPerExport":100,"maxExportResolution":"2160p","captionCustomization":true,"advancedEditing":true,"priority":1}'::jsonb, 2);

-- Like every other table: the app reaches data only through its server-side connection, and
-- row level security keeps these tables closed to anyone who reaches the database another way.
ALTER TABLE "plans" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "billing_events" ENABLE ROW LEVEL SECURITY;
