import type { NextConfig } from "next";

// LAN device origins allowed to reach Next.js dev resources (HMR) while
// running `bun run dev`. Empty by default — loopback always works. Set
// PINION_ALLOWED_DEV_ORIGINS="host1,host2" when testing from a phone/tablet.
const allowedDevOrigins = (process.env.PINION_ALLOWED_DEV_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  devIndicators: false,
  // The release bundle ships a self-contained console: `standalone` emits
  // `.next/standalone/server.js` plus only the files the server traces at
  // runtime, so the bundle does not carry sources or the whole node_modules.
  output: "standalone",
  // Pinion is excluded from the pnpm workspace and owns its own node_modules,
  // so Next must not infer the git repo root as the tracing root: that pulled
  // the whole repo (including `release/agent/pi-home` credentials) into the
  // standalone output and nested `server.js` under `packages/pinion-ui/`.
  outputFileTracingRoot: import.meta.dirname,
  // `app/api/pi/usage/route.ts` loads `pi-usage-meters/extensions/core.js` via
  // runtime dynamic import so Turbopack does not bundle its peer deps; include
  // the self-contained core file explicitly in standalone traces.
  outputFileTracingIncludes: {
    "/api/pi/usage": [
      "./node_modules/pi-usage-meters/package.json",
      "./node_modules/pi-usage-meters/extensions/core.js",
    ],
  },
  ...(allowedDevOrigins.length ? { allowedDevOrigins } : {}),
  // No serverExternalPackages needed: sqlite comes from the Bun runtime
  // itself (`bun:sqlite`), not from a native npm addon.
};

export default nextConfig;
