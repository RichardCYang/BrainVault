import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createAccountAvatarOperationGuard, getAccountAvatarTargetKey } from "../public/account-avatar-operation.js";
import { t } from "../public/i18n.js";

const read = name => readFileSync(new URL(`../public/${name}`, import.meta.url), "utf8");
const app = read("app.js");
const section = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));
const source = [
  section("function isWebAuthnSupported()", "function formatDate("),
  section("function setAccountMessage(", "function resetAccountSecurityOperationState("),
  section("function requireMfaPassword(", "function createPasskeyActionButton("),
  section("function setAccountPasskeyRegistering(", "function renderMfaSettings("),
  section('elements.accountPasskeyRegisterForm.addEventListener(', 'elements.mfaLoginTotpForm.addEventListener(')
].join("\n");

function fixture(create) {
  const { document, Event } = parseHTML(read("index.html"));
  document.visibilityState = "visible";
  document.hasFocus = () => true;
  const elements = {};
  for (const [, key, id] of app.matchAll(/(account(?:Passkey\w+|MfaPassword|SettingsMessage)): \$\("#([^"]+)"\)/g)) {
    elements[key] = document.getElementById(id);
  }
  const form = elements.accountPasskeyRegisterForm;
  form.reset = () => form.dispatchEvent(new Event("reset"));
  elements.accountMfaPassword.value = "test-password";
  elements.accountPasskeyName.value = "Laptop";
  const calls = [];
  const dependencies = {
    document, elements, t, getAccountAvatarTargetKey,
    state: { user: { id: "test" }, accountSettingsOpen: true, mfaStatus: { passkeys: [] } },
    accountSecurityOperationGuards: { passkeyRegister: createAccountAvatarOperationGuard() },
    window: { isSecureContext: true, PublicKeyCredential: {}, atob, btoa, location: new URL("https://notes.example.com/") },
    navigator: { credentials: { create } },
    api: async (path, { body }) => {
      calls.push({ path, body });
      return {
        challengeToken: "token",
        options: {
          challenge: "AQ", user: { id: "Ag" }, extensions: { credProps: true },
          ...(body.registrationTarget === "remote" ? {
            hints: ["hybrid"], timeout: 240_000,
            authenticatorSelection: {
              authenticatorAttachment: "cross-platform", residentKey: "required", userVerification: "required"
            },
            excludeCredentials: [{ type: "public-key", id: "BA", transports: ["hybrid"] }]
          } : {}),
          pubKeyCredParams: (body.registrationTarget === "remote" ? [-7, -257] : [-8, -7, -257])
            .map(alg => ({ type: "public-key", alg }))
        }
      };
    },
    acceptRotatedAuthenticationSession() {},
    encryptedCollections: { async forgetAccount() {} },
    async loadMfaSettings() {}
  };
  new Function(...Object.keys(dependencies), source)(...Object.values(dependencies));
  const submit = () => form.dispatchEvent(new Event("submit", { cancelable: true }));
  const submitRemote = () => {
    elements.accountPasskeyRegistrationTarget.querySelector('[value="remote"]').selected = true;
    submit();
  };
  return { ...dependencies, submit, submitRemote, calls, Event };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test("phone setup is an optional HTTPS link that never starts a registration on the computer", async () => {
  let prompts = 0;
  const { elements, window, Event, calls } = fixture(() => { prompts++; });
  const { accountPasskeyRegistrationTarget: target, accountPasskeyPhoneSetup: setup, accountPasskeyPhoneQr: qr } = elements;
  const select = value => {
    target.querySelector(`[value="${value}"]`).selected = true;
    target.dispatchEvent(new Event("change"));
  };
  window.location = new URL("http://localhost:4000/");
  select("remote");
  assert.ok(setup.classList.contains("hidden"));
  window.location = new URL("https://notes.example.com/?query=ignored#page=private");
  select("remote");
  assert.ok(!setup.classList.contains("hidden"));
  assert.equal(qr.hasAttribute("src"), false);
  setup.open = true;
  setup.dispatchEvent(new Event("toggle"));
  assert.equal(qr.getAttribute("src"), "/api/auth/mfa/passkeys/phone-setup.png");
  assert.equal(elements.accountPasskeyPhoneUrl.textContent, "https://notes.example.com/#passkey-setup");
  qr.dispatchEvent(new Event("error"));
  assert.ok(qr.classList.contains("hidden"));
  select("automatic");
  await settle();
  assert.equal(setup.open, false);
  assert.ok(setup.classList.contains("hidden"));
  assert.equal(prompts, 0);
  assert.equal(calls.length, 0);
});

test("the phone link opens security settings only after login in the same session", async () => {
  const state = { authenticated: false, user: null, accountSettingsOpen: false };
  const calls = [];
  const dependencies = {
    state, window: { location: new URL("https://notes.example.com/#passkey-setup") },
    captureAuthenticatedSessionScope: () => state.user,
    isCurrentAuthenticatedSessionScope: user => user === state.user && state.authenticated,
    showHome: async () => {},
    syncWorkspaceLocation: ({ replace }) => calls.push({ replace }),
    openAccountSettings: panel => calls.push(panel)
  };
  const restore = new Function(...Object.keys(dependencies),
    section("async function restoreWorkspaceLocationFromHashUnchecked(", "async function loadMe(")
    + "return restoreWorkspaceLocationFromHashUnchecked;"
  )(...Object.values(dependencies));
  assert.equal(await restore({ fallbackToHome: true }), false);
  state.authenticated = true;
  state.user = { id: "test" };
  const stale = restore({ fallbackToHome: true });
  state.user = { id: "other" };
  assert.equal(await stale, false);
  assert.deepEqual(calls, []);
  assert.equal(await restore({ fallbackToHome: true }), true);
  assert.equal(state.activeSecurityPanel, "settings");
  assert.deepEqual(calls, [{ replace: true }, "security"]);
});

test("automatic registration avoids Firefox's empty PRF input and never posts PRF results", async () => {
  let publicKey;
  const { submit, calls, elements } = fixture(async options => {
    publicKey = options.publicKey;
    if (!publicKey.extensions.prf?.eval?.first) {
      throw new DOMException("The operation failed for an unknown transient reason", "UnknownError");
    }
    return {
      id: "Aw", rawId: Uint8Array.of(3), type: "public-key",
      response: { clientDataJSON: Uint8Array.of(4), attestationObject: Uint8Array.of(5) },
      getClientExtensionResults: () => ({ credProps: { rk: true }, prf: { enabled: true, results: { first: new ArrayBuffer(32) } } })
    };
  });
  submit();
  submit();
  await settle();
  assert.equal(publicKey.extensions.prf.eval.first.byteLength, 32);
  assert.equal(publicKey.extensions.credProps, true);
  assert.deepEqual(publicKey.pubKeyCredParams.map(p => p.alg), [-8, -7, -257]);
  assert.deepEqual(calls.map(c => c.path), ["/api/auth/mfa/passkeys/options", "/api/auth/mfa/passkeys"]);
  assert.deepEqual(calls[1].body.response.clientExtensionResults, { credProps: { rk: true } });
  assert.equal(elements.accountPasskeyRegistrationMessage.textContent, t("mfa.passkeyAdded"));
});

test("QR registration omits PRF evaluation and preserves the server's hybrid options", async () => {
  let publicKey;
  const { submitRemote, calls, elements } = fixture(async options => {
    publicKey = options.publicKey;
    return {
      id: "Aw", rawId: Uint8Array.of(3), type: "public-key", authenticatorAttachment: "cross-platform",
      response: {
        clientDataJSON: Uint8Array.of(4), attestationObject: Uint8Array.of(5),
        getTransports: () => ["hybrid"], getPublicKeyAlgorithm: () => -7
      },
      getClientExtensionResults: () => ({ credProps: { rk: true }, prf: { results: { first: new ArrayBuffer(32) } } })
    };
  });
  submitRemote();
  await settle();
  assert.deepEqual(publicKey.extensions, { credProps: true });
  assert.deepEqual(publicKey.pubKeyCredParams.map(p => p.alg), [-7, -257]);
  assert.deepEqual(publicKey.hints, ["hybrid"]);
  assert.equal(publicKey.timeout, 240_000);
  assert.deepEqual(publicKey.authenticatorSelection, {
    authenticatorAttachment: "cross-platform", residentKey: "required", userVerification: "required"
  });
  assert.deepEqual(new Uint8Array(publicKey.excludeCredentials[0].id), Uint8Array.of(4));
  assert.deepEqual(calls.map(c => c.path), ["/api/auth/mfa/passkeys/options", "/api/auth/mfa/passkeys"]);
  const { response } = calls[1].body;
  assert.deepEqual(response.clientExtensionResults, { credProps: { rk: true } });
  assert.deepEqual(response.response.transports, ["hybrid"]);
  assert.equal(response.response.publicKeyAlgorithm, -7);
  assert.equal(elements.accountPasskeyRegistrationMessage.textContent, t("mfa.passkeyAdded"));
});

test("a browser that cannot parse the public key can still submit the original attestation", async () => {
  const unsupported = () => { throw new DOMException("Unknown COSE key type", "NotSupportedError"); };
  const { submitRemote, calls } = fixture(async () => ({
    id: "Aw", rawId: Uint8Array.of(3), type: "public-key",
    response: {
      clientDataJSON: Uint8Array.of(4), attestationObject: Uint8Array.of(5),
      getAuthenticatorData: unsupported, getPublicKey: unsupported, getPublicKeyAlgorithm: unsupported,
      getTransports: () => ["hybrid"]
    },
    getClientExtensionResults: () => ({})
  }));
  submitRemote();
  await settle();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body.response.response, {
    clientDataJSON: "BA", attestationObject: "BQ", transports: ["hybrid"]
  });
});

test("browser errors appear beside the submit button and leave registration ready to retry", async () => {
  const pending = Promise.withResolvers();
  const { submit, elements, calls } = fixture(() => pending.promise);
  const button = elements.accountPasskeyRegister;
  const message = elements.accountPasskeyRegistrationMessage;
  submit();
  await settle();
  assert.equal(button.disabled, false);
  assert.equal(button.getAttribute("aria-disabled"), "true");
  assert.equal(message.closest("article"), button.closest("article"));
  assert.equal(message.textContent, t("mfa.passkeyAdding"));
  pending.reject(new DOMException("The operation failed for an unknown transient reason", "UnknownError"));
  await settle();
  assert.equal(message.textContent, t("errors.PASSKEY_REGISTRATION_FAILED"));
  assert.ok(message.classList.contains("error"));
  assert.ok(!message.classList.contains("hidden"));
  assert.equal(button.getAttribute("aria-disabled"), "false");
  assert.equal(calls.length, 1);
  elements.accountPasskeyRegisterForm.reset();
  assert.equal(message.textContent, "");
});

for (const [failure, message] of [
  ["UnknownError", "mfa.passkeyRemoteUnsupported"],
  ["NotSupportedError", "mfa.passkeyRemoteUnsupported"],
  ["NotAllowedError", "mfa.passkeyRemoteOperationCancelled"],
  ["AbortError", "mfa.passkeyRemoteOperationCancelled"],
  [null, "mfa.passkeyRemoteOperationCancelled"]
]) {
  test(`QR registration handles ${failure ?? "a null credential"} without retrying or verifying`, async () => {
    let prompts = 0;
    const { submitRemote, elements, calls } = fixture(async () => {
      prompts++;
      if (!failure) return null;
      throw new DOMException("Registration failed", failure);
    });
    submitRemote();
    await settle();
    assert.equal(prompts, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.registrationTarget, "remote");
    const method = t("mfa.passkeyRegistrationAutomatic");
    assert.equal(elements.accountPasskeyRegistrationMessage.textContent, t(message, { method }));
    assert.equal(elements.accountPasskeyRegister.getAttribute("aria-disabled"), "false");
    assert.equal(elements.accountPasskeyRegistrationTarget.disabled, false);
  });
}

test("registration stops before the browser prompt if the tab loses focus", async () => {
  let prompted = false;
  const { submit, document, elements } = fixture(() => { prompted = true; });
  submit();
  document.hasFocus = () => false;
  await settle();
  assert.equal(prompted, false);
  assert.equal(elements.accountPasskeyRegistrationMessage.textContent, t("mfa.passkeyForegroundRequired"));
  assert.equal(elements.accountPasskeyRegister.getAttribute("aria-disabled"), "false");
});
