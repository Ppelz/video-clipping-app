import "server-only";
import { getEnv } from "../env";

export function getSupabaseConfig(): { url: string; key: string } | null {
  const { SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: key } = getEnv();
  return url && key ? { url, key } : null;
}
