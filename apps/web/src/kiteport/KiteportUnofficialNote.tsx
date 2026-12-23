import type { ComponentPropsWithoutRef } from "react";

import { APP_UNOFFICIAL_NOTE } from "../branding";
import { cn } from "../lib/utils";

/** Kiteport's unofficial attribution, shown wherever the web client presents its own brand. */
export function KiteportUnofficialNote({ className, ...props }: ComponentPropsWithoutRef<"p">) {
  return (
    <p className={cn("text-2xs leading-relaxed text-muted-foreground/80", className)} {...props}>
      {APP_UNOFFICIAL_NOTE}
    </p>
  );
}
