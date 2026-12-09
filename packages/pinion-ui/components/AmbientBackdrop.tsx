"use client";

import { useAppearanceRuntime } from "@/hooks/useAppearance";

/**
 * Full-viewport ambient backdrop rendered behind the translucent Liquid Glass
 * shell (`z-0`, `pointer-events-none`).
 *
 * Gives frosted panels (sidebar, top chrome, composer card, ACK dock, modals)
 * subtle atmospheric luminosity to refract — either from curated procedural
 * gradients (`aurora`, `obsidian`, `jade`, `rose`, `minimal`) or a locally
 * uploaded custom wallpaper (`custom`). Zero network or agent token overhead.
 */
export function AmbientBackdrop() {
  const { prefs, wallpaper } = useAppearanceRuntime();
  const isSolid = prefs.glass === "solid";
  const showCustom = !isSolid && prefs.backdrop === "custom" && Boolean(wallpaper);

  return (
    <div
      aria-hidden="true"
      data-ambient-backdrop={prefs.backdrop}
      className="ambient-backdrop pointer-events-none fixed inset-0 -z-10 overflow-hidden select-none"
    >
      {showCustom && wallpaper ? (
        <>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={wallpaper}
            alt=""
            className="h-full w-full scale-[1.03] object-cover transition-opacity duration-500"
          />
          <div className="ambient-dim-veil absolute inset-0" />
        </>
      ) : !isSolid ? (
        <>
          <div className="ambient-orb ambient-orb-1" />
          <div className="ambient-orb ambient-orb-2" />
          <div className="ambient-orb ambient-orb-3" />
          <div className="ambient-dim-veil absolute inset-0" />
        </>
      ) : null}
    </div>
  );
}
