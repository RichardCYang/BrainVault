import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createAccountAvatarOperationGuard, getAccountAvatarTargetKey } from "../public/account-avatar-operation.js";
import { setLanguage, supportedLanguages, t, translationCatalogs } from "../public/i18n.js";

const read = (name) => readFileSync(new URL(`../public/${name}`, import.meta.url), "utf8");
const app = read("app.js");
const source = app.slice(app.indexOf("function renderDependencyStatus()"), app.indexOf("function loadActiveSecurityPanel()"));

function fixture(api) {
  const { document } = parseHTML(read("index.html"));
  const state = { user: { id: "test" }, accountSettingsOpen: true };
  const elements = {};
  for (const [, key, id] of app.matchAll(/((?:dependency|runtime)Alert\w*): \$\("#([^"]+)"\)/g)) {
    elements[key] = document.getElementById(id);
  }
  const timers = new Map();
  const dependencies = {
    document, elements, state, api, t, getAccountAvatarTargetKey,
    window: {
      setTimeout: (fn, delay) => { timers.set(fn, delay); return fn; },
      clearTimeout: (fn) => timers.delete(fn)
    },
    accountSecurityOperationGuards: { dependencyStatus: createAccountAvatarOperationGuard() },
    isCurrentAccountSecurityOperation: (guard, op) =>
      state.accountSettingsOpen && guard.isCurrent(op, getAccountAvatarTargetKey(state.user))
  };
  const load = new Function(...Object.keys(dependencies), `${source}\nreturn loadDependencyStatus;`)(...Object.values(dependencies));
  return { state, elements, load, timers };
}

test("the security tab keeps a generic warning offline and clears it after a clean check", async () => {
  setLanguage("ko", { persist: false });
  const statuses = [{ needsAttention: true }, null, { needsAttention: false }];
  const { elements, load, timers } = fixture(async (path) => {
    assert.equal(path, "/api/auth/dependency-status");
    const status = statuses.shift();
    if (!status) throw new Error("offline");
    return status;
  });
  await load();
  assert.ok(elements.dependencyAlertBadge.closest("#account-tab-security"));
  assert.ok(elements.dependencyAlert.closest("#account-panel-security"));
  assert.equal(elements.dependencyAlert.classList.contains("hidden"), false);
  assert.equal(elements.dependencyAlertBadge.classList.contains("hidden"), false);
  assert.equal(elements.dependencyAlertBadge.textContent, "!");
  assert.equal(elements.dependencyAlertBadge.getAttribute("aria-label"), elements.dependencyAlertTitle.textContent);
  assert.match(elements.dependencyAlertDetail.textContent, /서버 관리자/);
  assert.doesNotMatch(elements.dependencyAlert.textContent, /\d/);
  assert.equal(timers.get(load), 60_000);
  await load();
  assert.match(elements.dependencyAlertDetail.textContent, /최신 보안 상태/);
  assert.equal(elements.dependencyAlertBadge.classList.contains("hidden"), false);
  await load();
  assert.ok(elements.dependencyAlert.classList.contains("hidden"));
  assert.ok(elements.dependencyAlertBadge.classList.contains("hidden"));
});

test("an incomplete check shows an availability notice without an update badge", async () => {
  setLanguage("ko", { persist: false });
  const { elements, load } = fixture(async () => ({ needsAttention: null }));
  await load();
  assert.equal(elements.dependencyAlert.classList.contains("hidden"), false);
  assert.match(elements.dependencyAlertDetail.textContent, /다시 확인/);
  assert.ok(elements.dependencyAlertBadge.classList.contains("hidden"));
});

test("late responses after closing settings neither display nor reschedule the alert", async () => {
  const pending = Promise.withResolvers();
  const { elements, state, load, timers } = fixture(() => pending.promise);
  const request = load();
  state.accountSettingsOpen = false;
  pending.resolve({ needsAttention: true });
  await request;
  assert.ok(elements.dependencyAlert.classList.contains("hidden"));
  assert.equal(timers.size, 0);
});

test("every supported language provides the complete alert", () => {
  for (const { code } of supportedLanguages) {
    for (const key of ["title", "action", "failed"]) {
      assert.ok(translationCatalogs[code].dependencyAlert[key]);
    }
  }
});
