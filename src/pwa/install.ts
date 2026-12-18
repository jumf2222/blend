// Installable-app support: registers the service worker (production builds only)
// and captures the browser's install prompt so the app can offer its own button.

import { createSignal } from "solid-js";

/** Chromium's install-prompt event (not in the DOM typings yet). */
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
}

const [installEvent, setInstallEvent] = createSignal<BeforeInstallPromptEvent | null>(null);

/** True when the browser says the app can be installed and it isn't yet. */
export const canInstall = () => installEvent() !== null;

export async function install() {
  const e = installEvent();
  if (!e) return;
  // A prompt event can only be used once.
  setInstallEvent(null);
  await e.prompt();
}

export function setupPwa() {
  window.addEventListener("beforeinstallprompt", (e) => {
    // Skip Chrome's own mini-infobar; the masthead shows an Install button instead.
    e.preventDefault();
    setInstallEvent(e as BeforeInstallPromptEvent);
  });
  window.addEventListener("appinstalled", () => setInstallEvent(null));

  if (import.meta.env.PROD && "serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {
        /* no offline support, but the game still works */
      });
    });
  }
}
