import { randomUUID } from "node:crypto";

export const windowsReservedDeviceNamePattern = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function createId(prefix: string) {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}
