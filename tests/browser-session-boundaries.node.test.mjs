import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { bindCustomIconLibrary } from "../public/custom-icon-library.js";
import { bindSessionChanges } from "../public/session-sync.js";
import { getAccountAvatarTargetKey } from "../public/account-avatar-operation.js";

test("other windows discard a replaced session once, including after a suspended page resumes", () => {
  const values = new Map();
  const localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value)
  };
  const browser = () => Object.assign(new EventTarget(), { localStorage, crypto, document: new EventTarget() });
  const first = browser();
  const second = browser();
  const changes = [];
  const announce = bindSessionChanges(first, () => assert.fail("must not reset the sender"));
  bindSessionChanges(second, reason => changes.push(reason));
  announce();
  const event = Object.assign(new Event("storage"), { key: [...values.keys()][0] });
  second.dispatchEvent(event);
  second.dispatchEvent(new Event("pageshow"));
  announce("logout");
  second.document.dispatchEvent(new Event("visibilitychange"));
  second.dispatchEvent(event);
  assert.deepEqual(changes, ["replace", "logout"]);
});

test("session changes use a channel if storage cannot be written", () => {
  const sent = [];
  const browser = Object.assign(new EventTarget(), {
    document: new EventTarget(), crypto,
    BroadcastChannel: class { postMessage(reason) { sent.push(reason); } }
  });
  bindSessionChanges(browser, () => {})("logout");
  assert.deepEqual(sent, ["logout"]);
});

const icon = "image:/upload/icons/u/a.png";
test("all icon library operations use the supplied authenticated transport", async () => {
  const calls = [];
  const library = bindCustomIconLibrary(async (path, options) => {
    calls.push([path, options?.method ?? "GET"]);
    return { icons: [{ value: icon, lastUsedAt: 1 }] };
  });
  const { entries } = await library.listCustomIconLibrary("u");
  await library.rememberCustomIconLibraryEntries("u", entries);
  await library.rememberCustomIconLibraryEntry("u", icon);
  await library.removeCustomIconLibraryEntry("u", icon);
  assert.deepEqual(calls, [
    ["/api/custom-icons", "GET"], ["/api/custom-icons/touch", "POST"],
    ["/api/custom-icons/restore", "POST"], ["/api/custom-icons", "DELETE"]
  ]);
});

const source = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const sessionFunctions = source.slice(source.indexOf("function getUserWorkspaceGeneration("), source.indexOf("function clearWorkspaceScopedPendingMutationTasks("));
test("the same tab keeps the original sign-in and workspace in its request headers", () => {
  const state = { authenticated: true, sessionBinding: "a".repeat(64), user: { id: "u", workspaceGeneration: 3 } };
  const helpers = runInNewContext(sessionFunctions + "\n({captureAuthenticatedSessionScope, isCurrentAuthenticatedSessionScope, authenticatedRequestHeaders})", {
    state, authenticationSessionGeneration: 1, getAccountAvatarTargetKey, Headers
  });
  const scope = helpers.captureAuthenticatedSessionScope();
  assert.ok(helpers.isCurrentAuthenticatedSessionScope(scope));
  state.sessionBinding = "b".repeat(64);
  assert.equal(helpers.isCurrentAuthenticatedSessionScope(scope), false);
  const headers = helpers.authenticatedRequestHeaders(scope);
  assert.equal(headers.get("X-BrainVault-Session"), "a".repeat(64));
  assert.equal(headers.get("X-BrainVault-Workspace-Generation"), "3");
});

function iconUi(overrides) {
  const state = {
    authenticated: true, user: { id: "u", workspaceGeneration: 1 }, customIconLibraryUserId: "u",
    customIconLibrary: [{ value: icon }], customIconLibraryRemovingValues: new Set()
  };
  const context = {
    state, customIconLibraryLoadGeneration: 0,
    authenticationSessionGeneration: 1, getAccountAvatarTargetKey,
    collectWorkspaceCustomIconLibraryEntries: () => [{ value: icon }],
    mergeCustomIconLibraryEntries: (...lists) => lists.flat(),
    t: key => key, ...overrides
  };
  const refresh = source.slice(source.indexOf("async function refreshCustomIconLibrary()"), source.indexOf("function rememberCustomIconSelection("));
  const remove = source.slice(source.indexOf("async function removeCustomIconLibraryItem("), source.indexOf("function handleCustomIconLibraryClick("));
  return runInNewContext(sessionFunctions + refresh + remove + "\n({state, refreshCustomIconLibrary, removeCustomIconLibraryItem})", context);
}

test("failed icon loads and delayed digest results cannot repopulate a replaced account", async () => {
  for (const fail of [true, false]) {
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const ui = iconUi({
      listCustomIconLibrary: async () => {
        if (fail) { started.resolve(); return pending.promise; }
        return { entries: [], removedKeys: [] };
      },
      filterRemovedCustomIconLibraryEntries: () => { started.resolve(); return pending.promise; }
    });
    const load = ui.refreshCustomIconLibrary();
    await started.promise;
    ui.state.user = { id: "v", workspaceGeneration: 1 };
    ui.state.customIconLibrary = [];
    if (fail) pending.reject(new Error("offline"));
    else pending.resolve([{ value: icon }]);
    await load;
    assert.deepEqual(ui.state.customIconLibrary, []);
  }
});

test("an old icon removal confirmation expires when the same account restores its workspace", async () => {
  const confirmation = Promise.withResolvers();
  let deletes = 0;
  const ui = iconUi({
    showConfirmDialog: () => confirmation.promise,
    renderCustomIconLibrary() {},
    removeCustomIconLibraryEntry: async () => { deletes++; }
  });
  const action = ui.removeCustomIconLibraryItem(0);
  ui.state.user = { id: "u", workspaceGeneration: 2 };
  confirmation.resolve(true);
  await action;
  assert.equal(deletes, 0);
  assert.equal(ui.state.customIconLibrary.length, 1);
});
