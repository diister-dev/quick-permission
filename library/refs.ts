export interface RefConvention {
  typeOf(ref: unknown): string | undefined;
  isWildcard(ref: unknown): boolean;
  wildcard(type: string): string;
  isOfType(ref: unknown, type: string): boolean;
  covers(held: unknown, asked: unknown): boolean;
  overlaps(a: unknown, b: unknown): boolean;
  prefixOf?(wildcard: string): string | undefined;
}

const ANY = "*";
const SEPARATOR = ":";

function heldPrefix(ref: string): string | null {
  const at = ref.indexOf(ANY);
  return at !== -1 && at === ref.length - 1 ? ref.slice(0, at) : null;
}

function isWellFormed(ref: string): boolean {
  const at = ref.indexOf(ANY);
  return at === -1 || at === ref.length - 1;
}

export const typedRefs: RefConvention = {
  typeOf(ref) {
    if (typeof ref !== "string") return undefined;
    const at = ref.indexOf(SEPARATOR);
    return at > 0 ? ref.slice(0, at) : undefined;
  },

  isWildcard(ref) {
    return typeof ref === "string" && ref.endsWith(ANY);
  },

  wildcard(type) {
    return `${type}${SEPARATOR}${ANY}`;
  },

  isOfType(ref, type) {
    return (
      ref === ANY ||
      (typeof ref === "string" &&
        ref.startsWith(`${type}${SEPARATOR}`) &&
        isWellFormed(ref))
    );
  },

  covers(held, asked) {
    if (held === ANY) return true;
    if (typeof held !== "string") return held === asked;
    const prefix = heldPrefix(held);
    if (prefix === null) return held === asked;
    return typeof asked === "string" && asked.startsWith(prefix);
  },

  overlaps(a, b) {
    if (a === ANY || b === ANY) return true;
    if (typeof a !== "string" || typeof b !== "string") return a === b;
    const left = heldPrefix(a);
    const right = heldPrefix(b);
    if (left !== null && right !== null) {
      return left.startsWith(right) || right.startsWith(left);
    }
    if (left !== null) return b.startsWith(left);
    if (right !== null) return a.startsWith(right);
    return a === b;
  },

  prefixOf(wildcard) {
    return heldPrefix(wildcard) ?? undefined;
  },
};
