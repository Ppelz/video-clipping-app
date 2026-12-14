/**
 * Personal-installation access control. ALLOWED_EMAILS is a comma-separated list; when it is
 * empty anyone with an account may use the app. Comparison ignores case and surrounding spaces.
 */
export function parseAllowList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

export function isEmailAllowed(email: string, allowList: readonly string[]): boolean {
  return allowList.length === 0 || allowList.includes(email.trim().toLowerCase());
}
