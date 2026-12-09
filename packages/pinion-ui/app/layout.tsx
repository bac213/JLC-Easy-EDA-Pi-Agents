import type { Metadata, Viewport } from "next";
import { appearanceBootScript } from "@/lib/appearance";
import { DARK_THEME, themeBootScript } from "@/lib/themes";
import "./globals.css";

export const metadata: Metadata = {
  title: "Pinion — Pi Agent Console",
  description: "Single-user web GUI for the Pi coding agent (JSON-RPC mode).",
};

export const viewport: Viewport = {
  themeColor: DARK_THEME.preview.app,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // `data-theme`/`data-glass`/`data-motion`/`color-scheme` are owned by the
    // boot scripts + ThemeProvider/AmbientBackdrop (see lib/themes.ts,
    // lib/appearance.ts). `suppressHydrationWarning` only silences attribute
    // diffs on this element — components below still hydrate strictly.
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeBootScript() + appearanceBootScript() }} />
      </head>
      <body className="bg-app text-fg antialiased">{children}</body>
    </html>
  );
}
