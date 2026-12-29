import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { afterEach, expect, it, vi } from "vitest";
import { bindEncryptedCollections } from "../public/encrypted-collections.js";
import { createCollectionKeys, sealCollectionDocument } from "../public/encrypted-collection-crypto.js";
import { deviceCollectionKeys } from "../public/encrypted-collection-device.js";

const confirm = vi.hoisted(() => vi.fn());
vi.mock("../public/app-dialog.js", () => ({ showConfirmDialog: confirm, showPromptDialog: vi.fn() }));
vi.mock("../public/i18n.js", () => ({ t: (key) => key, formatDateTime: () => "today" }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openForm(previous) {
  const { document, window } = parseHTML(readFileSync(new URL("../public/index.html", import.meta.url), "utf8"));
  const find = (id) => document.getElementById("encrypted-collections-" + id);
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("Option", function Option(label, value) {
    const option = document.createElement("option");
    option.textContent = label;
    option.value = value;
    return option;
  });
  find("auth").reset = () => {};
  find("dialog").showModal = () => { find("dialog").open = true; };
  Object.defineProperty(find("method"), "value", { value: "password" });
  const id = crypto.randomUUID();
  const password = "test-passphrase-for-revisions";
  const { key, keySlots } = await createCollectionKeys(id, password);
  const revision = previous ? 4 : 5;
  const sealed = await sealCollectionDocument(key, id, revision, { title: "Note", notes: [] }, keySlots);
  const api = vi.fn(async (path, options) => {
    if (path.endsWith("/status")) return { passkeys: [], totpEnabled: false };
    if (path.endsWith("/open")) return {
      id, keySlots, document: sealed, revision, headRevision: 5, legacy: false, challenge: "challenge"
    };
    if (path.endsWith("/unlock")) return { grant: "grant" };
    if (options.method === "PATCH") return { revision: 6, grant: "updated" };
    return { collections: [{ id, hasPrevious: true }] };
  });
  bindEncryptedCollections({
    api, captureScope: () => ({ targetKey: "owner" }), isCurrentScope: () => true, closeSidebar() {}
  });
  find("open").click();
  await vi.waitFor(() => expect(find("list").querySelectorAll("button")).toHaveLength(2));
  find("list").querySelectorAll("button")[Number(previous)].click();
  find("password").value = password;
  find("auth").dispatchEvent(new window.Event("submit"));
  return { api, id, find, window };
}

it("checks the head before opening a previous document and honors cancellation", async () => {
  const observe = vi.spyOn(deviceCollectionKeys, "observeRevision").mockResolvedValue(false);
  confirm.mockResolvedValue(false);
  const { id, api } = await openForm(true);
  await vi.waitFor(() => expect(confirm).toHaveBeenCalled());
  expect(observe).toHaveBeenCalledWith(["owner", id], 5);
  expect(api.mock.calls.some(([path]) => path.endsWith("/unlock"))).toBe(false);
});

it("allows backup but never obtains a write grant after a rollback warning", async () => {
  vi.spyOn(deviceCollectionKeys, "observeRevision").mockResolvedValue(false);
  confirm.mockResolvedValue(true);
  const { api, find } = await openForm(true);
  await vi.waitFor(() => expect(find("title-input").value).toBe("Note"));
  expect(find("save").disabled).toBe(true);
  expect(find("delete").disabled).toBe(true);
  expect(find("backup").disabled).toBe(false);
  expect(api.mock.calls.some(([path]) => path.endsWith("/unlock"))).toBe(false);
});

it("keeps unsaved edits when another tab has advanced past the save response", async () => {
  const observe = vi.spyOn(deviceCollectionKeys, "observeRevision").mockImplementation(async (_, value) => value < 6);
  const { id, find, window } = await openForm(false);
  await vi.waitFor(() => expect(find("title-input").value).toBe("Note"));
  find("title-input").value = "Updated";
  find("title-input").dispatchEvent(new window.Event("input"));
  find("save").click();
  await vi.waitFor(() => expect(find("status").textContent).toBe("encryptedCollections.olderRevision"));
  expect(observe).toHaveBeenCalledWith(["owner", id], 6);
  expect(find("save").disabled).toBe(false);
  expect(find("title-input").value).toBe("Updated");
});
