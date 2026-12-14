import { UPLOAD_EXTENSIONS } from "@clipping/shared";
import { Plus } from "lucide-react";
import Link from "next/link";
import { LocalDemo } from "@/components/landing/local-demo";
import { Logo } from "@/components/layout/logo";
import { Button } from "@/components/ui/button";
import { describeLimits, formatMoney } from "@/components/billing/describe";
import { Badge } from "@/components/ui/feedback";
import { getAuthState } from "@/server/auth/session";
import { billingEnabled } from "@/server/billing/enabled";
import { loadPublicPlans } from "@/server/billing/plans";
import { getEnv } from "@/server/env";

export const dynamic = "force-dynamic";

const allSections = [
  ["#features", "Features"],
  ["#how", "How it works"],
  ["#pricing", "Pricing"],
  ["#faq", "FAQ"],
] as const;

const features = [
  {
    title: "Trim on a real timeline",
    body: "Drag in and out points, nudge by a tenth of a second, or type exact times.",
    ready: true,
  },
  {
    title: "Arrange the story",
    body: "Keep several clips per video and put them in the order you want.",
    ready: true,
  },
  {
    title: "Frame for each platform",
    body: "Preview 9:16, 4:5, 1:1 and 16:9 crops before you commit.",
    ready: true,
  },
  {
    title: "Choose a caption look",
    body: "Set caption style and position per clip, ready for when captions are rendered.",
    ready: true,
  },
  {
    title: "Find moments automatically",
    body: "The video is transcribed and read for hooks, stories and strong endings. You get ranked suggestions with an AI estimate of each clip's score.",
    ready: true,
  },
  {
    title: "Read the transcript",
    body: "A timed transcript for every analyzed video, kept with the project.",
    ready: true,
  },
  {
    title: "Render finished files",
    body: "Word-timed captions burned into finished vertical files.",
    ready: false,
  },
];

const steps = [
  [
    "Upload a long video",
    "Podcast, talk, stream or interview. Its length and format are read for you.",
  ],
  [
    "Review suggestions",
    "Preview the moments the AI found, or mark your own start and end while you watch.",
  ],
  ["Shape each clip", "Pick the frame and caption style, then order the clips."],
  ["Take your cuts", "Download an edit list today. Finished video exports are in development."],
] as const;

const faqs = [
  [
    "Does it find clips for me?",
    "Yes, when the server has a transcription service and a language model set up. It suggests ranked clips with a reason and a score. The score is an AI estimate, not a promise of views. You can add any suggestion to your clips and trim it, or mark moments yourself.",
  ],
  [
    "Can I export finished videos?",
    "Not yet. You can download your original file and a list of your cuts with their settings.",
  ],
  [
    "Which files can I upload?",
    `${UPLOAD_EXTENSIONS.map((e) => e.toUpperCase()).join(", ")}. H.264 video in MP4 plays most reliably.`,
  ],
  [
    "Can I import from a link?",
    "Yes, for direct video files, Dropbox shared links and publicly shared Google Drive files. YouTube and similar sites don't allow downloads, so upload your own copy.",
  ],
  [
    "Who can see my videos?",
    "Only your account. Every project and file request is checked against the signed-in user.",
  ],
] as const;

async function signedIn() {
  try {
    return (await getAuthState()).status === "authenticated";
  } catch (error) {
    // The public page stays up during a sign-in outage; it only changes two links.
    console.error("[landing] Could not check the session:", error);
    return false;
  }
}

export default async function LandingPage() {
  const billing = billingEnabled();
  const sections = billing ? allSections : allSections.filter(([href]) => href !== "#pricing");
  const plans = billing ? await loadPublicPlans() : null;
  const authed = await signedIn();
  const start = authed ? "/dashboard/new" : "/signup";

  return (
    <div className="min-h-dvh">
      <header className="sticky top-0 z-30 border-b bg-background/95">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-4">
          <Logo />
          <nav aria-label="Page sections" className="hidden gap-6 md:flex">
            {sections.map(([href, label]) => (
              <a
                key={href}
                href={href}
                className="text-sm text-muted-foreground transition-colors hover:text-foreground"
              >
                {label}
              </a>
            ))}
          </nav>
          <div className="flex gap-2">
            {!authed && (
              <Button asChild variant="ghost" size="sm">
                <Link href="/login">Sign in</Link>
              </Button>
            )}
            <Button asChild size="sm">
              <Link href={authed ? "/dashboard" : "/signup"}>
                {authed ? "Open dashboard" : "Get started"}
              </Link>
            </Button>
          </div>
        </div>
      </header>

      <main>
        <section className="mx-auto grid max-w-6xl items-center gap-10 px-4 py-14 lg:grid-cols-[1fr_1.1fr] lg:py-24">
          <div className="space-y-6">
            <h1 className="text-4xl leading-[1.05] font-semibold tracking-[-0.03em] text-balance sm:text-6xl">
              Turn one long video into the clips worth posting
            </h1>
            <p className="max-w-md text-lg text-muted-foreground">
              Upload once, mark your best moments on a timeline and set each one up for vertical,
              square or wide.
            </p>
            <div className="flex flex-wrap gap-3">
              <Button asChild size="lg">
                <Link href={start}>{authed ? "New project" : billing ? "Start free" : "Sign in"}</Link>
              </Button>
              <Button asChild size="lg" variant="outline">
                <a href="#how">See how it works</a>
              </Button>
            </div>
            <p className="text-sm text-muted-foreground">In development: rendered exports.</p>
          </div>
          <LocalDemo maxBytes={getEnv().MAX_UPLOAD_MB * 1024 * 1024} ctaHref={start} />
        </section>

        <section id="features" className="scroll-mt-14 border-t">
          <div className="mx-auto max-w-6xl px-4 py-16">
            <h2 className="text-2xl font-semibold tracking-tight">What you can do</h2>
            <ul className="mt-8 grid gap-x-12 md:grid-cols-2">
              {features.map((feature) => (
                <li key={feature.title} className="border-t py-5">
                  <h3 className="flex flex-wrap items-center gap-2 font-medium">
                    {feature.title}
                    {!feature.ready && <Badge tone="warning">In development</Badge>}
                  </h3>
                  <p className="mt-1 text-sm text-muted-foreground">{feature.body}</p>
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section id="how" className="scroll-mt-14 border-t bg-surface">
          <div className="mx-auto max-w-6xl px-4 py-16">
            <h2 className="text-2xl font-semibold tracking-tight">How it works</h2>
            <ol className="mt-8 grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
              {steps.map(([title, body], index) => (
                <li key={title} className="border-l-2 border-primary/60 pl-4">
                  <p className="text-sm text-primary tabular-nums">Step {index + 1}</p>
                  <h3 className="mt-1 font-medium">{title}</h3>
                  <p className="mt-1 text-sm text-muted-foreground">{body}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        {billing && (
        <section id="pricing" className="scroll-mt-14 border-t">
          <div className="mx-auto max-w-6xl px-4 py-16">
            <h2 className="text-2xl font-semibold tracking-tight">Pricing</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              Start free. Upgrade from your dashboard when you need more room. Prices are per month.
            </p>
            {plans ? (
              <div className="mt-8 grid divide-y rounded-lg border md:grid-cols-3 md:divide-x md:divide-y-0">
                {plans.map((plan) => (
                  <div
                    key={plan.tier}
                    className="flex flex-col p-6"
                    data-testid={`landing-plan-${plan.tier}`}
                  >
                    <h3 className="font-medium">{plan.name}</h3>
                    <p className="mt-3 text-3xl font-semibold tracking-tight">
                      {plan.priceMinor === 0 ? "Free" : formatMoney(plan.priceMinor, plan.currency)}
                      {plan.priceMinor > 0 && (
                        <span className="text-sm font-normal text-muted-foreground">
                          {" "}
                          per month
                        </span>
                      )}
                    </p>
                    <p className="mt-1 text-sm text-muted-foreground">{plan.description}</p>
                    <ul className="mt-5 mb-6 space-y-2 text-sm">
                      {describeLimits(plan.limits).map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                    <Button
                      asChild
                      className="mt-auto"
                      variant={plan.priceMinor === 0 ? "default" : "outline"}
                    >
                      <Link href={start}>
                        {plan.priceMinor === 0 ? "Start free" : "Start free, upgrade later"}
                      </Link>
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="mt-8 rounded-lg border p-6 text-sm text-muted-foreground">
                The plans can&apos;t be shown right now. Try again in a moment.
              </p>
            )}
          </div>
        </section>
        )}

        <section id="faq" className="scroll-mt-14 border-t">
          <div className="mx-auto max-w-3xl px-4 py-16">
            <h2 className="text-2xl font-semibold tracking-tight">Questions</h2>
            <div className="mt-6 divide-y border-y">
              {faqs.map(([question, answer]) => (
                <details key={question} className="group py-4">
                  <summary className="flex list-none items-center justify-between gap-4 font-medium">
                    {question}
                    <Plus
                      aria-hidden
                      className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-45"
                    />
                  </summary>
                  <p className="mt-2 text-sm text-muted-foreground">{answer}</p>
                </details>
              ))}
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-4 py-8 text-sm text-muted-foreground">
          <Logo />
          <nav aria-label="Footer" className="flex flex-wrap gap-5">
            {sections.map(([href, label]) => (
              <a key={href} href={href} className="hover:text-foreground">
                {label}
              </a>
            ))}
            <Link href="/login" className="hover:text-foreground">
              Sign in
            </Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
