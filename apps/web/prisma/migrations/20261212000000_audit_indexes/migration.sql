-- Indexes found missing by the production-readiness audit.
-- clip_renders: both foreign keys are ON DELETE SET NULL, so deleting a suggestion or a clip
-- scanned the whole table.
CREATE INDEX "clip_renders_suggested_clip_id_idx" ON "clip_renders"("suggested_clip_id");
CREATE INDEX "clip_renders_clip_selection_id_idx" ON "clip_renders"("clip_selection_id");

-- payments: the billing maintenance run looks for stale PENDING checkouts.
CREATE INDEX "payments_status_created_at_idx" ON "payments"("status", "created_at");

-- subscriptions: webhooks and the maintenance run look a subscription up by these codes.
CREATE INDEX "subscriptions_pending_subscription_id_idx" ON "subscriptions"("pending_subscription_id");
CREATE INDEX "subscriptions_superseded_subscription_id_idx" ON "subscriptions"("superseded_subscription_id");
