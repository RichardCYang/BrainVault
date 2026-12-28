import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

class FakeHTMLElement {}
globalThis.HTMLElement = FakeHTMLElement;

const observerInstances = [];
class FakeIntersectionObserver {
  constructor(callback, options) {
    this.callback = callback;
    this.options = options;
    this.targets = new Set();
    this.disconnectCalls = 0;
    observerInstances.push(this);
  }

  observe(target) { this.targets.add(target); }
  unobserve(target) { this.targets.delete(target); }
  disconnect() {
    this.disconnectCalls += 1;
    this.targets.clear();
  }
}
globalThis.IntersectionObserver = FakeIntersectionObserver;

const mermaidModuleUrl = new URL("../public/mermaid-block.js", import.meta.url);
const databaseModuleUrl = new URL("../public/database-block.js", import.meta.url);
const { hydrateMermaidPreviews } = await import(`${mermaidModuleUrl.href}?resource-lifecycle`);
const { hydrateDatabaseUrlPreviews } = await import(`${databaseModuleUrl.href}?resource-lifecycle`);

function makeMermaidTarget(id) {
  const target = new FakeHTMLElement();
  target.dataset = { mermaidSource: `flowchart TD; A${id}-->B${id}` };
  target.isConnected = true;
  target.classList = { remove() {}, add() {} };
  target.replaceChildren = () => {};
  target.append = () => {};
  target.querySelector = () => null;
  target.getAttribute = () => "Mermaid diagram";
  return target;
}

test("Mermaid lazy hydration releases previous render targets before observing the current page", async () => {
  const firstObserverIndex = observerInstances.length;
  const perPage = 100;
  let previous = [];

  for (let page = 0; page < 8; page += 1) {
    for (const target of previous) target.isConnected = false;
    const previews = Array.from({ length: perPage }, (_, index) => makeMermaidTarget(`${page}-${index}`));
    await hydrateMermaidPreviews({ querySelectorAll: () => previews });
    previous = previews;
  }

  const observer = observerInstances[firstObserverIndex];
  assert.ok(observer);
  assert.equal(observer.targets.size, perPage);
  assert.equal(observer.disconnectCalls, 7);

  await hydrateMermaidPreviews({ querySelectorAll: () => [] });
  assert.equal(observer.targets.size, 0);
  assert.equal(observer.disconnectCalls, 8);
});

test("database previews bind once, do not contact sites on render, and ignore detached cells", async () => {
  const observerCount = observerInstances.length;
  const listeners = [];
  const preview = {
    dataset: { url: "https://example.test/one" }, isConnected: true,
    addEventListener(name, fn) { assert.equal(name, "click"); listeners.push(fn); }
  };
  const root = { querySelectorAll: () => [preview] };
  let requests = 0;
  for (let i = 0; i < 10; i++) hydrateDatabaseUrlPreviews(root, async () => { requests++; return null; });
  assert.equal(observerInstances.length, observerCount);
  assert.equal(listeners.length, 1);
  preview.isConnected = false;
  listeners[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requests, 0);
});

test("AI citations load previews only on activation, without an observer retaining detached targets", async () => {
  const source = await readFile(new URL("../public/ai-chat-block.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /new IntersectionObserver/);
  assert.match(source, /citation\.addEventListener\("click",[^}]*hydrateRenderedAiChatLink\(citation, fetchPreview\)/);
});
