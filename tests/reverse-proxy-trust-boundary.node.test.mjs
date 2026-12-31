import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeClientAddress } from "../src/lib/network-address.ts";
import {
  createExpressTrustProxySetting,
  forwardedForAddresses,
  forwardedProtocol,
  getClientIpAddressFromTrustedProxyRequest,
  isHttpsRequestFromTrustedProxy
} from "../src/lib/reverse-proxy.ts";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (relativePath) => readFileSync(join(rootDir, relativePath), "utf8").replace(/\r\n/g, "\n");

test("the public NGINX example applies the same limits and timeouts regardless of path case", () => {
  const config = read("deploy/nginx.conf.example");
  const mapPattern = (name) => {
    const block = config.split("map $uri $brainvault_" + name + "_key {")[1]?.split("}")[0];
    assert.ok(block);
    // A map key includes the ~* modifier in the same token as the pattern.
    const entry = block.match(/^\s*~\*(\S+)\s+\$binary_remote_addr;$/m);
    assert.ok(entry);
    return new RegExp(entry[1], "i");
  };
  const api = mapPattern("api");
  const auth = mapPattern("auth");
  for (const path of ["/api/auth/login", "/API/auth/login", "/Api/Auth/Login", "/api/MFA/status"]) {
    assert.match(path, api);
    assert.match(path, auth);
  }
  assert.doesNotMatch("/api/authors/", auth);
  assert.doesNotMatch("/health", api);
  assert.doesNotMatch("/vendor/yjs/yjs.mjs", api);
  const longRequest = config.match(/location ~\* (\S+) \{[^}]*proxy_read_timeout 3600s;/);
  assert.ok(longRequest);
  const timeout = new RegExp(longRequest[1], "i");
  for (const path of ["/Api/Data/export", "/API/Collaboration/ws", "/API/Snapshots"]) {
    assert.match(path, api);
    assert.doesNotMatch(path, auth);
    assert.match(path, timeout);
  }
  assert.doesNotMatch("/API/SnapshotsOther", timeout);
  assert.match(config, /proxy_set_header X-Forwarded-For\s+\$remote_addr;/);
});

test("numeric hop trust spoofing is reproducible in the retired decision model and rejected now", () => {
  const request = {
    headers: { "x-forwarded-proto": "https" },
    socket: { remoteAddress: "203.0.113.77" }
  };

  const retiredHopTrustDecision = 1 > 0 && forwardedProtocol(request.headers) === "https";
  assert.equal(retiredHopTrustDecision, true);
  assert.equal(isHttpsRequestFromTrustedProxy(request, ["loopback"]), false);
  assert.throws(
    () => createExpressTrustProxySetting(1, []),
    /TRUST_PROXY_HOPS must remain 0/
  );
});

test("forwarded protocol parsing rejects duplicate, comma-delimited, and non-HTTP values", () => {
  assert.equal(forwardedProtocol({ "x-forwarded-proto": "https" }), "https");
  assert.equal(forwardedProtocol({ "x-forwarded-proto": " HTTPS " }), "https");
  assert.equal(forwardedProtocol({ "x-forwarded-proto": "https, http" }), null);
  assert.equal(forwardedProtocol({ "x-forwarded-proto": ["https", "http"] }), null);
  assert.equal(forwardedProtocol({ "x-forwarded-proto": "wss" }), null);
});


test("interface scopes are local to IPv6 sockets and never accepted in a forwarded chain", () => {
  assert.equal(normalizeClientAddress("192.0.2.2%eth0"), null);
  assert.equal(normalizeClientAddress("fe80::1%eth0"), "fe80::1");
  for (const value of ["fe80::1%eth0", "192.0.2.2%eth0", "198.51.100.10, fe80::1%eth0"]) {
    assert.equal(forwardedForAddresses({ "x-forwarded-for": value }), null);
  }
});

test("websocket client IP follows the same explicit trusted-proxy boundary", () => {
  const directSpoof = {
    headers: { "x-forwarded-for": "198.51.100.10" },
    socket: { remoteAddress: "203.0.113.77" }
  };
  assert.equal(getClientIpAddressFromTrustedProxyRequest(directSpoof, ["loopback"]), "203.0.113.77");

  const oneProxy = {
    headers: { "x-forwarded-for": "198.51.100.10" },
    socket: { remoteAddress: "127.0.0.1" }
  };
  assert.equal(getClientIpAddressFromTrustedProxyRequest(oneProxy, ["loopback"]), "198.51.100.10");

  const appendedSpoof = {
    headers: { "x-forwarded-for": "192.0.2.99, 198.51.100.10" },
    socket: { remoteAddress: "127.0.0.1" }
  };
  assert.equal(getClientIpAddressFromTrustedProxyRequest(appendedSpoof, ["loopback"]), "198.51.100.10");

  const malformedChain = {
    headers: { "x-forwarded-for": "nope, 198.51.100.10" },
    socket: { remoteAddress: "127.0.0.1" }
  };
  assert.deepEqual(forwardedForAddresses(malformedChain.headers), null);
  assert.equal(getClientIpAddressFromTrustedProxyRequest(malformedChain, ["loopback"]), "unknown");
});

test("production wiring requires encrypted transport and exact reverse-proxy peers", () => {
  const envSource = read("src/config/env.ts");
  const middlewareSource = read("src/middleware/https.ts");
  const collaborationSource = read("src/lib/collaboration-server.ts");

  assert.match(envSource, /TRUST_PROXY_HOPS must remain 0/);
  assert.match(envSource, /TRUST_PROXY_ADDRESSES must not trust every address/);
  assert.match(envSource, /HTTPS_MODE must be proxy or posh-acme in production/);
  assert.match(envSource, /HTTPS_MODE=proxy requires TRUST_PROXY_ADDRESSES/);
  assert.match(middlewareSource, /isHttpsRequestFromTrustedProxy\(req, options\.trustedProxyAddresses\)/);
  assert.doesNotMatch(middlewareSource, /req\.secure/);
  assert.match(
    collaborationSource,
    /isHttpsRequestFromTrustedProxy\(request, env\.TRUST_PROXY_ADDRESSES\)/
  );
  assert.match(collaborationSource, /if \(sourceIp === "unknown"\) \{/);
  assert.match(collaborationSource, /rejectWebSocketUpgrade\(socket, 400, "A valid client network address is required"\)/);
});
