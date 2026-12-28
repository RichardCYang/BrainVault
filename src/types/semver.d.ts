declare module "semver" {
  export function gt(version: string, other: string): boolean;
  export function satisfies(version: string, range: string): boolean;
  export function validRange(range: string): string | null;
  export function valid(version: string): string | null;
}
