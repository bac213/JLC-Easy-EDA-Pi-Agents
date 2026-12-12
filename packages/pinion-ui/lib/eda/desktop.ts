/**
 * Optional Electron bridge (`packages/desktop` preload exposes
 * `window.desktopBridge`). Every call is best-effort: in a plain browser the
 * helper reports "not available" and the UI keeps its path input instead of
 * throwing.
 */
export interface DesktopDirectoryOptions {
  title?: string;
  defaultPath?: string;
}

export interface DesktopBridgeLike {
  isDesktop?: boolean;
  selectDirectory?: (options?: DesktopDirectoryOptions) => Promise<string | null>;
}

function bridge(): DesktopBridgeLike | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { desktopBridge?: DesktopBridgeLike }).desktopBridge;
  if (!candidate || typeof candidate.selectDirectory !== "function") return null;
  return candidate;
}

/** True when the app runs inside the Electron shell with a usable picker. */
export function hasDesktopBridge(): boolean {
  return bridge() !== null;
}

/** Native folder picker, or null in a browser / on cancel / on IPC failure. */
export async function pickDirectory(
  options?: DesktopDirectoryOptions,
): Promise<string | null> {
  const desktop = bridge();
  if (!desktop?.selectDirectory) return null;
  try {
    const picked = await desktop.selectDirectory(options);
    return typeof picked === "string" && picked.trim() ? picked : null;
  } catch {
    return null;
  }
}
