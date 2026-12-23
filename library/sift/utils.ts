// Vendored from sift.js (https://github.com/crcn/sift.js) — MIT licensed.
// `$where` operator removed (security: arbitrary code execution).

export type Key = string | number;
export type Comparator = (a: unknown, b: unknown) => boolean;

export const typeChecker = <TType>(type: string) => {
  const typeString = "[object " + type + "]";
  return function (value: unknown): value is TType {
    return getClassName(value) === typeString;
  };
};

const getClassName = (value: unknown): string =>
  Object.prototype.toString.call(value);

type Typed = { readonly type: string; readonly value: unknown };

const BSON_NUMBERS: ReadonlySet<unknown> = new Set(["Long", "Int32", "Double"]);

const integerOrFloat = (value: object): number | bigint => {
  const text = String(value);
  return /^-?\d+$/.test(text) ? BigInt(text) : Number(text);
};

// The type MongoDB compares a value within, and the value to compare there. Two
// values of different types are never equal nor ordered: a date is no number,
// and an ObjectId is not the text of its hexadecimal form.
export const typed = (value: unknown): Typed => {
  if (value === null || value === undefined) return { type: "null", value };
  if (typeof value === "bigint") return { type: "number", value };
  if (typeof value !== "object") return { type: typeof value, value };
  if (value instanceof Date) return { type: "date", value: value.getTime() };
  if (isArray(value)) return { type: "array", value };
  const bson = (value as { _bsontype?: unknown })._bsontype;
  if (bson === "ObjectId" || bson === "ObjectID") {
    return { type: "id", value: String(value) };
  }
  if (BSON_NUMBERS.has(bson)) {
    return { type: "number", value: integerOrFloat(value) };
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
    const json = (value as { toJSON: () => unknown }).toJSON();
    return typeof bson === "string"
      ? { type: bson, value: json }
      : typed(json);
  }
  return { type: "object", value };
};

const ORDERED: ReadonlySet<string> = new Set([
  "number",
  "string",
  "date",
  "id",
  "boolean",
]);

export const isLess = (a: unknown, b: unknown): boolean => {
  const left = typed(a);
  const right = typed(b);
  return (
    left.type === right.type &&
    ORDERED.has(left.type) &&
    (left.value as number) < (right.value as number)
  );
};

export const coercePotentiallyNull = (value: unknown): unknown =>
  value == null ? null : value;

export const isArray = typeChecker<unknown[]>("Array");
// deno-lint-ignore ban-types
export const isObject = typeChecker<Object>("Object");
// deno-lint-ignore ban-types
export const isFunction = typeChecker<Function>("Function");

export const isProperty = (item: object, key: PropertyKey): boolean => {
  return (
    Object.prototype.hasOwnProperty.call(item, key) &&
    !isFunction((item as Record<PropertyKey, unknown>)[key as string])
  );
};

export const isVanillaObject = (value: unknown): boolean => {
  if (value == null || typeof value !== "object") return false;
  const ctor = (value as { constructor?: unknown }).constructor as
    | { toString(): string }
    | undefined;
  if (!ctor) return false;
  return (
    (ctor === Object ||
      ctor === Array ||
      ctor.toString() === "function Object() { [native code] }" ||
      ctor.toString() === "function Array() { [native code] }") &&
    !(value as { toJSON?: unknown }).toJSON
  );
};

export const equals = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b) || a === b) return true;
  const left = typed(a);
  const right = typed(b);
  if (left.type !== right.type) return false;
  if (left.type === "null") return true;
  if (left.type === "number") {
    return (
      (left.value as number) == (right.value as number) ||
      (Number.isNaN(left.value) && Number.isNaN(right.value))
    );
  }

  if (isArray(left.value) && isArray(right.value)) {
    const others = right.value;
    return (
      left.value.length === others.length &&
      left.value.every((item, index) => equals(item, others[index]))
    );
  }
  if (isObject(left.value) && isObject(right.value)) {
    const objA = left.value as Record<string, unknown>;
    const objB = right.value as Record<string, unknown>;
    const keys = Object.keys(objA);
    return (
      keys.length === Object.keys(objB).length &&
      keys.every(
        (key) => Object.hasOwn(objB, key) && equals(objA[key], objB[key]),
      )
    );
  }
  return left.value === right.value;
};
