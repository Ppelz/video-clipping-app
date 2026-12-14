import "server-only";
import type { CurrentUser } from "@clipping/shared";
import { getDb } from "./db";

/**
 * Creates the application records for a Supabase user on first sight (user, profile and
 * free subscription, atomically) and keeps the email in step with Supabase.
 */
export async function ensureUserProfile({ id, email }: CurrentUser) {
  const db = getDb();
  const find = () =>
    db.user.findUnique({ where: { id }, include: { profile: true, subscription: true } });

  let user = await find();
  if (!user?.profile || !user.subscription || user.email !== email) {
    // skipDuplicates makes concurrent first requests safe.
    await db.$transaction([
      db.user.createMany({ data: [{ id, email }], skipDuplicates: true }),
      db.profile.createMany({ data: [{ userId: id }], skipDuplicates: true }),
      db.subscription.createMany({ data: [{ userId: id }], skipDuplicates: true }),
      db.user.update({ where: { id }, data: { email } }),
    ]);
    user = await find();
  }
  const { profile, subscription } = user ?? {};
  if (!user || !profile || !subscription) throw new Error(`User records are incomplete: ${id}`);

  return {
    id,
    email,
    createdAt: user.createdAt,
    displayName: profile.displayName,
    defaultAspectRatio: profile.defaultAspectRatio,
    defaultCaptions: profile.defaultCaptions,
    plan: subscription.plan,
    subscriptionStatus: subscription.status,
  };
}
