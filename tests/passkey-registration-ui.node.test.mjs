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
    window: { isSecureContext: true, PublicKeyCredential: {}, atob, btoa },
    navigator: { credentials: { create } },
    api: async (path, { body }) => {
      calls.push({ path, body });
      return {
        challengeToken: "token",
        options: {
          challenge: "AQ", user: { id: "Ag" }, extensions: { credProps: true },
          pubKeyCredParams: [-50, -49, -48].map(alg => ({ type: "public-key", alg }))
        }
      };
    },
    acceptRotatedAuthenticationSession() {},
    encryptedCollections: { async forgetAccount() {} },
    async loadMfaSettings() {}
  };
  new Function(...Object.keys(dependencies), source)(...Object.values(dependencies));
  const submit = () => form.dispatchEvent(new Event("submit", { cancelable: true }));
  return { ...dependencies, submit, calls };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test("registration avoids Firefox's empty PRF input and never posts PRF results", async () => {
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
  assert.deepEqual(publicKey.pubKeyCredParams.map(p => p.alg), [-50, -49, -48]);
  assert.deepEqual(calls.map(c => c.path), ["/api/auth/mfa/passkeys/options", "/api/auth/mfa/passkeys"]);
  assert.deepEqual(calls[1].body.response.clientExtensionResults, { credProps: { rk: true } });
  assert.equal(elements.accountPasskeyRegistrationMessage.textContent, t("mfa.passkeyAdded"));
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

test("cancelling QR registration keeps its own guidance and does not start another prompt", async () => {
  let prompts = 0;
  const { submit, elements, calls } = fixture(async () => {
    prompts++;
    throw new DOMException("Cancelled", "NotAllowedError");
  });
  elements.accountPasskeyRegistrationTarget.querySelector('[value="remote"]').selected = true;
  submit();
  await settle();
  assert.equal(prompts, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.registrationTarget, "remote");
  assert.equal(elements.accountPasskeyRegistrationMessage.textContent, t("mfa.passkeyRemoteOperationCancelled"));
  assert.equal(elements.accountPasskeyRegistrationTarget.disabled, false);
});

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
