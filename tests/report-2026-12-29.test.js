import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sanitizeRenderedHtml } from "../src/lib/markdown.js";
import { renderServerBlockHtml } from "../public/rendered-html-sanitizer.js";
import { createCollaborationBlockId } from "../public/collaboration.js";
import { collaborationBlockPrefix } from "../src/lib/collaboration-block-reservations.js";
import { revokeAuthSession } from "../src/lib/auth-sessions.js";
import { expandIpv6, isPrivateAddress } from "../src/lib/network-address.js";

afterEach(() => vi.unstubAllGlobals());

describe("collaboration and display boundaries", () => {
  it("generates fresh IDs in the server-assigned namespace", () => {
    const prefix = collaborationBlockPrefix("owner", "page");
    const id = createCollaborationBlockId(prefix);
    expect(id).toMatch(/^blk_[a-f0-9]{24}_[a-f0-9]{32}$/);
    expect(id.startsWith(prefix)).toBe(true);
    expect(createCollaborationBlockId(prefix)).not.toEqual(id);
    expect(() => createCollaborationBlockId("")).toThrow();
  });

  it("filters page icon URLs on both sides and keeps supported accordion icons", () => {
    const { document, Element, Node } = parseHTML("<html><body><div></div></body></html>");
    vi.stubGlobal("document", document);
    vi.stubGlobal("Element", Element);
    vi.stubGlobal("Node", Node);
    const target = document.querySelector("div");
    for (const value of ["image:/api/pages/p/icon", "image: /api/pages/p/icon", "image:/upload/icons/u/i.png", "icon:star", "✅"]) {
      const html = `<span class="rendered-accordion-item-icon" data-icon-value="${value}"></span>`;
      const allowed = !value.includes("/api/");
      expect(sanitizeRenderedHtml(html).includes("data-icon-value")).toBe(allowed);
      renderServerBlockHtml(target, html);
      expect(target.firstElementChild.hasAttribute("data-icon-value")).toBe(allowed);
    }
  });

  it("revokes and disconnects the same canonical device session", async () => {
    const execute = vi.fn().mockResolvedValue({ affectedRows: 1 });
    const id = await revokeAuthSession("owner", "SES_AaBb", 1, { execute });
    expect(id).toBe("ses_aabb");
    expect(execute.mock.calls[0][1][0]).toBe(id);
  });

  it("removes zone IDs consistently from both IPv6 address forms", () => {
    for (const address of ["fe80::1", "::ffff:192.168.1.1"]) {
      expect(expandIpv6(address + "%eth0")).toEqual(expandIpv6(address));
      expect(isPrivateAddress(address + "%eth0")).toBe(true);
    }
  });
});
