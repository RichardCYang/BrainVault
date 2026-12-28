export const auditOptions: string[];
export function auditDependencies(signal?: AbortSignal): Promise<{
  fixable: string[];
  unpatched: string[];
}>;
