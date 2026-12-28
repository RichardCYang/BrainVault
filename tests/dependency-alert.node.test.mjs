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
    formatDate: () => "12:34",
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

test("security tab shows both kinds of findings, retains stale results and clears after a clean check", async () => {
  setLanguage("ko", { persist: false });
  const statuses = [{ checkedAt: 1, fixable: 1, unpatched: 2 }, null, { checkedAt: 2, fixable: 0, unpatched: 0 }];
  const { elements, load, timers } = fixture(async (path) => {
    assert.equal(path, "/api/auth/dependency-status");
    const status = statuses.shift();
    if (!status) throw new Error("offline");
    return status;
  });
  await load();
  assert.equal(elements.dependencyAlertCount.textContent, "3");
  assert.ok(elements.dependencyAlertCount.closest("#account-tab-security"));
  assert.ok(elements.dependencyAlert.closest("#account-panel-security"));
  assert.equal(elements.dependencyAlert.classList.contains("hidden"), false);
  assert.match(elements.dependencyAlertDetail.textContent, /1개는 수정 버전.*2개는 아직/);
  assert.match(elements.dependencyAlertChecked.textContent, /12:34/);
  assert.equal(timers.get(load), 60_000);
  await load();
  assert.match(elements.dependencyAlertDetail.textContent, /최신 의존성 상태/);
  assert.equal(elements.dependencyAlertCount.textContent, "3");
  await load();
  assert.ok(elements.dependencyAlert.classList.contains("hidden"));
  assert.ok(elements.dependencyAlertCount.classList.contains("hidden"));
});

test("runtime notices have a separate patch target and share the security badge", async () => {
  setLanguage("ko", { persist: false });
  const runtime = { checkedAt: 1, updateVersion: "24.23.0", failed: false };
  const results = [{ runtime }, { runtime, fixable: 2 }, { runtime: { ...runtime, failed: true } }, {}];
  const { elements, load } = fixture(async () => results.shift());
  await load();
  assert.ok(elements.runtimeAlert.closest("#account-panel-security"));
  assert.equal(elements.runtimeAlert.classList.contains("hidden"), false);
  assert.ok(elements.dependencyAlert.classList.contains("hidden"));
  assert.match(elements.runtimeAlertTitle.textContent, /Node\.js.*v24\.23\.0/);
  assert.match(elements.runtimeAlertDetail.textContent, /재시작/);
  assert.equal(elements.dependencyAlertCount.textContent, "1");
  await load();
  assert.equal(elements.dependencyAlertCount.textContent, "3");
  await load();
  assert.match(elements.runtimeAlertDetail.textContent, /다시 확인/);
  assert.match(elements.runtimeAlertChecked.textContent, /12:34/);
  await load();
  assert.ok(elements.runtimeAlert.classList.contains("hidden"));
  assert.ok(elements.dependencyAlertCount.classList.contains("hidden"));
});

test("late responses after closing settings neither display nor reschedule the alert", async () => {
  const pending = Promise.withResolvers();
  const { elements, state, load, timers } = fixture(() => pending.promise);
  const request = load();
  state.accountSettingsOpen = false;
  pending.resolve({ checkedAt: 1, fixable: 1, unpatched: 0 });
  await request;
  assert.ok(elements.dependencyAlert.classList.contains("hidden"));
  assert.equal(timers.size, 0);
});

test("every supported language provides the complete alert", () => {
  for (const { code } of supportedLanguages) {
    for (const key of ["title", "action", "failed"]) assert.ok(translationCatalogs[code].runtimeAlert[key]);
    for (const key of ["title", "fixable", "unpatched", "checked", "failed"]) {
      assert.ok(translationCatalogs[code].dependencyAlert[key]);
    }
  }
});
