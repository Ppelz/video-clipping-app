import "server-only";
import { getEnv } from "./env";

/** A fresh random value for one response. Only scripts carrying it may run. */
export function makeNonce(): string {
  return Buffer.from(crypto.randomUUID()).toString("base64");
}

const origin = (value: string | undefined): string | null => {
  try {
    return value ? new URL(value).origin : null;
  } catch {
    return null;
  }
};

/**
 * The Content-Security-Policy for pages. The browser may talk to this site, to the storage
 * service (uploads and signed downloads go straight there) and to Supabase (sign-in), and
 * nowhere else. Scripts need the per-response nonce, so an injected `<script>` does not run.
 * Styles allow inline because the component library sets style attributes.
 */
export function buildCsp(nonce: string): string {
  const env = getEnv();
  const storage = origin(env.S3_PUBLIC_ENDPOINT ?? env.S3_ENDPOINT);
  const supabase = origin(env.SUPABASE_URL);
  const dev = process.env.NODE_ENV !== "production";
  const list = (...values: (string | null | false)[]) => values.filter(Boolean).join(" ");
  const directives = [
    `default-src 'self'`,
    `script-src ${list(`'self'`, `'nonce-${nonce}'`, `'strict-dynamic'`, dev && `'unsafe-eval'`)}`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src ${list(`'self'`, "blob:", "data:", storage)}`,
    `media-src ${list(`'self'`, "blob:", storage)}`,
    `font-src 'self'`,
    `connect-src ${list(`'self'`, storage, supabase, dev && "ws:")}`,
    `frame-ancestors 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    `object-src 'none'`,
  ];
  if (origin(env.APP_URL)?.startsWith("https:")) directives.push("upgrade-insecure-requests");
  return directives.join("; ");
}

/** Browsers keep using HTTPS for a year once they have seen it once. Only sent over HTTPS. */
export function hstsHeader(): string | null {
  return origin(getEnv().APP_URL)?.startsWith("https:")
    ? "max-age=31536000; includeSubDomains"
    : null;
}
