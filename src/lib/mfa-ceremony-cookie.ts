import type { Request, Response } from "express";
import { env } from "../config/env.js";
import { createOpaqueToken, signCeremonyBinding, verifyCeremonyBinding } from "./mfa.js";
import { readUniqueCookieValue } from "./session-cookie-policy.js";

const secureCookie = env.HTTPS_MODE !== "off" || new URL(env.PUBLIC_ORIGIN).protocol === "https:";
const ceremonyLifetimeMs = 5 * 60_000;

export const mfaCeremonyCookieName = secureCookie
  ? "__Host-brainvault_mfa_ceremony"
  : "brainvault_mfa_ceremony";

const cookieOptions = {
  httpOnly: true,
  secure: secureCookie,
  sameSite: "strict" as const,
  path: "/"
};

export function getOrCreateMfaCeremonyBinding(req: Request) {
  return readMfaCeremonyBinding(req) ?? createOpaqueToken();
}

export function setMfaCeremonyBinding(res: Response, binding: string) {
  res.cookie(mfaCeremonyCookieName, signCeremonyBinding(mfaCeremonyCookieName, binding), { ...cookieOptions, maxAge: ceremonyLifetimeMs });
  res.setHeader("Cache-Control", "private, no-store");
}

export function readMfaCeremonyBinding(req: Request) {
  const value = readUniqueCookieValue(req.header("cookie"), mfaCeremonyCookieName);
  return verifyCeremonyBinding(mfaCeremonyCookieName, value);
}

export function clearMfaCeremonyBinding(res: Response) {
  res.clearCookie(mfaCeremonyCookieName, cookieOptions);
  res.setHeader("Cache-Control", "private, no-store");
}
