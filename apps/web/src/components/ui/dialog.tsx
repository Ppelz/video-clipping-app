"use client";

import { X } from "lucide-react";
import { Dialog as Primitive } from "radix-ui";
import type * as React from "react";
import { cn } from "@/lib/utils";

export const Dialog = Primitive.Root;
export const DialogTrigger = Primitive.Trigger;
export const DialogClose = Primitive.Close;

export function DialogContent({
  title,
  description,
  className,
  children,
}: {
  title: string;
  description: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <Primitive.Portal>
      <Primitive.Overlay className="fixed inset-0 z-40 bg-black/60" />
      <Primitive.Content
        className={cn(
          "fixed top-1/2 left-1/2 z-50 w-[min(26rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-lg border bg-surface p-5 shadow-2xl",
          className,
        )}
      >
        <Primitive.Title className="font-medium">{title}</Primitive.Title>
        <Primitive.Description className="mt-1 text-sm text-muted-foreground">
          {description}
        </Primitive.Description>
        {children}
        <Primitive.Close
          aria-label="Close"
          className="absolute top-3 right-3 rounded p-1 text-muted-foreground hover:text-foreground"
        >
          <X className="size-4" />
        </Primitive.Close>
      </Primitive.Content>
    </Primitive.Portal>
  );
}
