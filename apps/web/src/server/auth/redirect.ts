/** Accepts only same-origin paths, to prevent open redirects after sign-in. */
export function safeRedirectPath(
  value: string | null | undefined,
  fallback = "/dashboard",
): string {
  if (!value || !value.startsWith("/")) return fallback;
  const base = "http://internal.invalid";
  const resolved = new URL(value, base);
  if (resolved.origin !== base || resolved.pathname.startsWith("//")) return fallback;
  return `${resolved.pathname}${resolved.search}`;
}
