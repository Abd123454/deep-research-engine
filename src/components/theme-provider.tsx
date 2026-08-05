"use client";

import * as React from "react";
import { ThemeProvider as NextThemesProvider } from "next-themes";

// P-SCRIPT: Next.js 16 + React 19 warns about <script> tags rendered
// inside React components. next-themes injects an inline script for
// flash-prevention (FOUC). The warning is cosmetic — the script IS in
// the SSR HTML and DOES execute before paint. We wrap the children in
// a <div suppressHydrationWarning> so React doesn't flag the script's
// presence as a hydration issue. The script itself still runs.
export function ThemeProvider({
  children,
  ...props
}: React.ComponentProps<typeof NextThemesProvider>) {
  return (
    <NextThemesProvider {...props}>
      <div suppressHydrationWarning>{children}</div>
    </NextThemesProvider>
  );
}
