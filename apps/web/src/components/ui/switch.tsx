"use client";

import { Switch as Primitive } from "radix-ui";
import type * as React from "react";

export function Switch(props: React.ComponentProps<typeof Primitive.Root>) {
  return (
    <Primitive.Root
      className="h-5 w-9 shrink-0 rounded-full border border-input bg-raised transition-colors data-[state=checked]:border-primary data-[state=checked]:bg-primary"
      {...props}
    >
      <Primitive.Thumb className="block size-3.5 translate-x-0.5 rounded-full bg-foreground transition-transform data-[state=checked]:translate-x-[18px] data-[state=checked]:bg-primary-foreground" />
    </Primitive.Root>
  );
}
