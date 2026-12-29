export function auditDependencies(signal?: AbortSignal): Promise<{
  fixable: string[];
  unpatched: string[];
}>;
