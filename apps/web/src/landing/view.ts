/**
 * Which top-level view opens (landing page or the app; redesign 2, D-082). The landing page shows
 * on the home address for a first-time visitor and whenever the address ends in #intro; #app, a
 * shared-venue path (/v/…) or any other path opens the app. Kept free of DOM access so it is tested.
 */

export type View = "landing" | "app";

/** localStorage key: "seen" once the visitor went from the landing page into the app. */
export const LANDING_KEY = "bottleneck.landing.v1";
export const INTRO_HASH = "#intro";
export const APP_HASH = "#app";

export function decideView(path: string, hash: string, seen: boolean): View {
  const home = path === "/" || path === "/index.html";
  if (!home) return "app";
  if (hash === INTRO_HASH) return "landing";
  if (hash === "" || hash === "#") return seen ? "app" : "landing";
  return "app";
}

/** Whether the landing page was passed before in this browser (blocked storage counts as not seen). */
export function landingSeen(): boolean {
  try {
    return window.localStorage.getItem(LANDING_KEY) === "seen";
  } catch {
    return false;
  }
}

export function rememberLandingSeen(): void {
  try {
    window.localStorage.setItem(LANDING_KEY, "seen");
  } catch {
    // Private mode: the landing page shows again next visit, which is fine.
  }
}

/** The view for the current address (browser only). */
export function currentView(): View {
  return decideView(window.location.pathname, window.location.hash, landingSeen());
}
