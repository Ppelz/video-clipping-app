"use client";

import { Activity, CreditCard, FolderOpen, Home, LogOut, Menu, Plus, Settings } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { signOut } from "@/server/auth/actions";
import { Logo } from "./logo";

const allItems = [
  { href: "/dashboard", label: "Home", icon: Home },
  { href: "/dashboard/projects", label: "Projects", icon: FolderOpen },
  { href: "/dashboard/new", label: "New project", icon: Plus },
  { href: "/dashboard/billing", label: "Plan and billing", icon: CreditCard },
  { href: "/dashboard/settings", label: "Settings", icon: Settings },
  { href: "/dashboard/system", label: "System status", icon: Activity },
];

function Navigation({
  email,
  billing,
  onNavigate,
}: {
  email: string;
  billing: boolean;
  onNavigate?: () => void;
}) {
  const pathname = usePathname();
  const items = billing ? allItems : allItems.filter(({ href }) => href !== "/dashboard/billing");
  return (
    <>
      <nav aria-label="Main" className="flex flex-col gap-0.5">
        {items.map(({ href, label, icon: Icon }) => {
          const active = href === "/dashboard" ? pathname === href : pathname.startsWith(href);
          return (
            <Link
              key={href}
              href={href}
              onClick={onNavigate}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-raised hover:text-foreground",
                active && "bg-raised text-foreground",
              )}
            >
              <Icon aria-hidden className="size-4" />
              {label}
            </Link>
          );
        })}
      </nav>
      <div className="mt-auto border-t pt-3">
        <p className="truncate px-2.5 pb-1 text-xs text-muted-foreground" title={email}>
          {email}
        </p>
        <form action={signOut}>
          <Button type="submit" variant="ghost" size="sm" className="w-full justify-start">
            <LogOut aria-hidden /> Sign out
          </Button>
        </form>
      </div>
    </>
  );
}

export function AppShell({
  email,
  billing,
  children,
}: {
  email: string;
  billing: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[14rem_minmax(0,1fr)]">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:p-3">
        Skip to content
      </a>
      <aside className="sticky top-0 hidden h-dvh flex-col gap-5 border-r bg-surface p-3 lg:flex">
        <div className="px-2.5 pt-1">
          <Logo href="/dashboard" />
        </div>
        <Navigation email={email} billing={billing} />
      </aside>
      <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b bg-background px-4 lg:hidden">
        <Logo href="/dashboard" />
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="Open menu">
              <Menu />
            </Button>
          </DialogTrigger>
          <DialogContent
            title="Menu"
            description="Move around the app"
            className="top-0 right-0 left-auto flex h-dvh w-72 translate-x-0 translate-y-0 flex-col gap-4 rounded-none"
          >
            <Navigation email={email} billing={billing} onNavigate={() => setOpen(false)} />
          </DialogContent>
        </Dialog>
      </header>
      <main id="main" className="mx-auto w-full max-w-6xl space-y-6 p-4 sm:p-6 lg:p-8">
        {children}
      </main>
    </div>
  );
}
