const changeKey = "brainvault.sessionChange.v1";

// The shared signal carries no user information or credentials. Storage events
// cover other windows, and the epoch lets a suspended page catch up on resume.
export function bindSessionChanges(browser, onChange) {
  function readEpoch() {
    try { return browser.localStorage.getItem(changeKey); }
    catch { return null; }
  }
  let epoch = readEpoch();
  function reconcile() {
    const current = readEpoch();
    if (current === epoch) return;
    epoch = current;
    onChange(current?.startsWith("logout:") ? "logout" : "replace");
  }
  browser.addEventListener("storage", (event) => {
    if (event.key === changeKey || event.key === null) reconcile();
  });
  browser.addEventListener("pageshow", reconcile);
  browser.document.addEventListener("visibilitychange", () => {
    if (!browser.document.hidden) reconcile();
  });

  let channel;
  try {
    channel = new browser.BroadcastChannel(changeKey);
    channel.onmessage = (event) => onChange(event.data);
  } catch { /* Storage events remain available in older browsers. */ }

  return function announceSessionChange(reason = "replace") {
    try {
      const next = `${reason}:${browser.crypto.randomUUID()}`;
      browser.localStorage.setItem(changeKey, next);
      epoch = next;
    } catch {
      // Private browsing or a full storage quota can prevent the write.
      try { channel?.postMessage(reason); } catch { /* Requests remain bound. */ }
    }
  };
}
