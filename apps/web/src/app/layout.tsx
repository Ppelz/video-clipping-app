import { GeistSans } from "geist/font/sans";
import type { Metadata } from "next";
import "./globals.css";

// Every page is rendered per request so it can carry that response's script nonce (see proxy.ts).
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: { default: "Clipping: cut short clips from long videos", template: "%s · Clipping" },
  description: "Upload a long video, mark the moments worth keeping and prepare short clips.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={GeistSans.variable}>
      <body>{children}</body>
    </html>
  );
}
