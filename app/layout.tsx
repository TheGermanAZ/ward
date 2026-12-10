import type { Metadata, Viewport } from "next";
import { JetBrains_Mono, Outfit } from "next/font/google";
import { Analytics } from "@vercel/analytics/next";
import { SpeedInsights } from "@vercel/speed-insights/next";
import type { ReactNode } from "react";
import { Providers } from "./_components/providers";
import { FINISH_BOOT_SCRIPT } from "./_components/finish";
import "./globals.css";

const outfit = Outfit({ variable: "--font-outfit", subsets: ["latin"], weight: ["400", "500", "600", "700"] });
const jetbrainsMono = JetBrains_Mono({ variable: "--font-jetbrains-mono", subsets: ["latin"], weight: ["400", "500", "600"] });

export const metadata: Metadata = {
  title: "Ward war room",
  description:
    "An on-call cockpit for canary deploys: live service health, chaos drills, and an eve Commander that triages incidents and asks before it rolls back.",
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#0A0B0E" },
    { media: "(prefers-color-scheme: light)", color: "#ECEBE6" },
  ],
};

export default function RootLayout({ children }: { readonly children: ReactNode }) {
  return (
    <html
      lang="en"
      data-finish="obsidian"
      className={`${outfit.variable} ${jetbrainsMono.variable} dark`}
      // The boot script may switch the finish before hydration.
      suppressHydrationWarning
    >
      <head>
        {/* Apply a saved finish before first paint, so Aluminum users never see an Obsidian flash. */}
        <script dangerouslySetInnerHTML={{ __html: FINISH_BOOT_SCRIPT }} />
      </head>
      <body className="min-h-dvh bg-canvas text-ink antialiased">
        <Providers>{children}</Providers>
        <Analytics />
        <SpeedInsights />
      </body>
    </html>
  );
}
