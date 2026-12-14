import Link from "next/link";

/** A pair of in/out brackets around a playhead. */
export function Logo({ href = "/" }: { href?: string }) {
  return (
    <Link href={href} className="flex items-center gap-2 font-semibold tracking-tight">
      <svg aria-hidden viewBox="0 0 20 20" className="size-5" fill="none">
        <path d="M6 3H3v14h3M14 3h3v14h-3" stroke="var(--primary)" strokeWidth="2.2" />
        <path d="M10 5v10" stroke="var(--foreground)" strokeWidth="2" />
      </svg>
      Clipping
    </Link>
  );
}
