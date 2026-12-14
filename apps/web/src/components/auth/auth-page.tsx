import { Logo } from "@/components/layout/logo";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { signInWithGoogle } from "@/server/auth/actions";
import { getSupabaseConfig } from "@/server/auth/config";
import { getEnv } from "@/server/env";

export function authConfigured() {
  return getSupabaseConfig() !== null;
}

export function AuthPage({
  title,
  description,
  google = false,
  next,
  footer,
  children,
}: {
  title: string;
  description: string;
  google?: boolean;
  next?: string;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  const configured = authConfigured();
  return (
    <main className="flex min-h-dvh flex-col items-center px-4 pt-6 pb-12">
      <div className="w-full max-w-5xl">
        <Logo />
      </div>
      <div className="my-auto w-full max-w-sm space-y-5 pt-10">
        <header className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          <p className="text-sm text-muted-foreground">{description}</p>
        </header>
        {!configured && (
          <Alert>
            Accounts are switched off. Set <code>SUPABASE_URL</code> and{" "}
            <code>SUPABASE_PUBLISHABLE_KEY</code> in <code>.env</code>, then restart.
          </Alert>
        )}
        {google && configured && getEnv().AUTH_GOOGLE_ENABLED === "true" && (
          <>
            <form action={signInWithGoogle}>
              {next && <input type="hidden" name="next" value={next} />}
              <Button type="submit" variant="outline" className="w-full">
                Continue with Google
              </Button>
            </form>
            <p className="flex items-center gap-3 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
              or use email
            </p>
          </>
        )}
        {children}
        {footer && <p className="text-sm text-muted-foreground">{footer}</p>}
      </div>
    </main>
  );
}
