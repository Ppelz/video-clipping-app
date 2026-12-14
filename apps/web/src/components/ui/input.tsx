import type * as React from "react";
import { cn } from "@/lib/utils";

const field =
  "h-9 w-full rounded-md border border-input bg-background px-3 text-base transition-colors placeholder:text-muted-foreground/70 hover:border-muted-foreground/50 disabled:cursor-not-allowed disabled:opacity-50 md:text-sm";

export function Input({ className, ...props }: React.ComponentProps<"input">) {
  return <input className={cn(field, className)} {...props} />;
}

/** Native select: accessible and uses the platform picker on phones. */
export function Select({ className, ...props }: React.ComponentProps<"select">) {
  return <select className={cn(field, "pr-8", className)} {...props} />;
}
