// What a path reads where a document holds nothing. No data can hold it.
export const MISSING: unique symbol = Symbol("missing");

// How two objects are compared. MongoDB tells { x, y } from { y, x }: "kept" is
// for what a list also asks the server. "ignored" is for a request body, whose
// author chooses the order; a key set to undefined counts as missing there.
export type KeyOrder = "kept" | "ignored";

type Read = { readonly kind: string; readonly value: unknown };

// The order MongoDB gives to the kinds of values. The first is also the kind of
// a missing one.
const KINDS: readonly string[] = [
  "null",
  "number",
  "string",
  "object",
  "array",
  "binary",
  "objectId",
  "bool",
  "date",
  "timestamp",
  "regex",
];

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The type of a value the driver built. A request body can hold a "_bsontype",
// even in a prototype copied from "__proto__": only one that a class gives counts.
export function bsonType(value: object): string | undefined {
  if (!("_bsontype" in value) || Object.hasOwn(value, "_bsontype")) {
    return undefined;
  }
  let owner: object | null = Object.getPrototypeOf(value);
  while (owner !== null && !Object.hasOwn(owner, "_bsontype")) {
    owner = Object.getPrototypeOf(owner);
  }
  const maker: unknown = owner?.constructor;
  const isClass = typeof maker === "function" && maker.prototype === owner;
  const type = value._bsontype;
  return isClass && typeof type === "string" ? type : undefined;
}

export function isScalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value !== "object" ||
    value instanceof Date ||
    value instanceof RegExp ||
    ArrayBuffer.isView(value) ||
    bsonType(value) !== undefined
  );
}

// A field that is not the object's own counts as well, whoever uses the object
// reads it too. What every object inherits does not, nor does a method.
export function fieldOf(item: object, name: string): unknown {
  const own = Object.hasOwn(item, name);
  if (!own && name in Object.prototype) return MISSING;
  const value = (item as Record<string, unknown>)[name];
  return own || (value !== undefined && typeof value !== "function")
    ? value
    : MISSING;
}

// A number no JavaScript type holds, as an exact fraction: MongoDB tells the
// decimal 0.1 from the float 0.1, which is a little more.
type Fraction = { readonly over: bigint; readonly under: bigint };

type Numeric = number | bigint | Fraction;

function decimal(text: string): Numeric {
  const parts = /^(-?\d+)(?:\.(\d+))?(?:E([+-]\d+))?$/.exec(text);
  if (parts === null) return Number(text);
  const [, whole, digits = "", exponent = "0"] = parts;
  const power = Number(exponent) - digits.length;
  const over = BigInt(whole + digits);
  return power < 0
    ? { over, under: 10n ** BigInt(-power) }
    : { over: over * 10n ** BigInt(power), under: 1n };
}

function fractionOf(value: Numeric): Fraction {
  if (typeof value === "object") return value;
  if (typeof value === "bigint") return { over: value, under: 1n };
  let [whole, under] = [value, 1n];
  while (!Number.isInteger(whole)) {
    whole *= 2;
    under *= 2n;
  }
  return { over: BigInt(whole), under };
}

const isUnbounded = (value: Numeric): value is number =>
  typeof value === "number" && !Number.isFinite(value);

function compareNumbers(a: Numeric, b: Numeric): number {
  if (typeof a === "object" || typeof b === "object") {
    if (isUnbounded(a)) return compareNumbers(a, 0);
    if (isUnbounded(b)) return compareNumbers(0, b);
    const [x, y] = [fractionOf(a), fractionOf(b)];
    return compareNumbers(x.over * y.under, y.over * x.under);
  }
  if (a < b) return -1;
  if (a > b) return 1;
  return Number(Number.isNaN(b)) - Number(Number.isNaN(a));
}

// Binary data is ordered by length, then subtype, then bytes: so is this text.
function binaryText(bytes: Uint8Array, subtype: number): string {
  const hex = (byte: number) => byte.toString(16).padStart(2, "0");
  const length = String(bytes.length).padStart(10, "0");
  return length + hex(subtype) + Array.from(bytes, hex).join("");
}

function readDriverValue(type: string, value: object): Read {
  switch (type) {
    case "ObjectId":
    case "ObjectID":
      return { kind: "objectId", value: String(value) };
    case "Long":
      return { kind: "number", value: BigInt(String(value)) };
    case "Int32":
    case "Double":
      return { kind: "number", value: Number(value) };
    case "Decimal128":
      return { kind: "number", value: decimal(String(value)) };
    case "Timestamp":
      return { kind: "timestamp", value: BigInt(String(value)) };
    case "Binary": {
      const { buffer, position, sub_type } = value as {
        buffer: Uint8Array;
        position: number;
        sub_type: number;
      };
      const bytes = buffer.subarray(0, position);
      return { kind: "binary", value: binaryText(bytes, sub_type) };
    }
    default:
      return { kind: type, value: String(JSON.stringify(value)) };
  }
}

// The kind MongoDB compares a value within, and what it compares there: a date
// is no number, and an id is not the text of its hexadecimal form.
export function read(value: unknown): Read {
  if (value === null || value === undefined || value === MISSING) {
    return { kind: "null", value: null };
  }
  if (typeof value === "boolean") return { kind: "bool", value };
  if (typeof value === "bigint") return { kind: "number", value };
  if (typeof value !== "object") return { kind: typeof value, value };
  if (Array.isArray(value)) return { kind: "array", value };
  if (value instanceof Date) return { kind: "date", value: value.getTime() };
  if (value instanceof RegExp) return { kind: "regex", value: String(value) };
  if (ArrayBuffer.isView(value)) {
    const { buffer, byteOffset, byteLength } = value;
    const bytes = new Uint8Array(buffer, byteOffset, byteLength);
    return { kind: "binary", value: binaryText(bytes, 0) };
  }
  const type = bsonType(value);
  if (type !== undefined) return readDriverValue(type, value);
  if ("toJSON" in value && typeof value.toJSON === "function") {
    return read(value.toJSON());
  }
  return { kind: "object", value };
}

// MongoDB compares the bytes of UTF-8. The order of UTF-16 differs from it on
// surrogates alone: they stand for the characters that come last.
function compareTexts(a: string, b: string): number {
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index++) {
    const x = a.charCodeAt(index);
    const y = b.charCodeAt(index);
    if (x === y) continue;
    const surrogate = (unit: number) => unit >= 0xd800 && unit <= 0xdfff;
    if (surrogate(x) !== surrogate(y)) return surrogate(x) ? 1 : -1;
    return x - y;
  }
  return a.length - b.length;
}

function compareKinds(a: string, b: string): number {
  if (a === b) return 0;
  return KINDS.indexOf(a) - KINDS.indexOf(b) || compareTexts(a, b);
}

function compareLists(
  a: readonly unknown[],
  b: readonly unknown[],
  keys: KeyOrder,
): number {
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index++) {
    const order = compare(a[index], b[index], keys);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

function entriesOf(value: object, keys: KeyOrder): [string, unknown][] {
  const entries = Object.entries(value);
  return keys === "kept"
    ? entries
    : entries
        .filter(([, inner]) => inner !== undefined)
        .sort(([a], [b]) => compareTexts(a, b));
}

function compareDocuments(a: object, b: object, keys: KeyOrder): number {
  const left = entriesOf(a, keys);
  const right = entriesOf(b, keys);
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index++) {
    const [name, value] = left[index];
    const [other, against] = right[index];
    const order =
      compareKinds(read(value).kind, read(against).kind) ||
      compareTexts(name, other) ||
      compare(value, against, keys);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

// Below zero when a comes first in BSON's order, above when b does.
function compare(a: unknown, b: unknown, keys: KeyOrder): number {
  const left = read(a);
  const right = read(b);
  if (left.kind !== right.kind) return compareKinds(left.kind, right.kind);
  const [x, y] = [left.value, right.value];
  if (left.kind === "number") return compareNumbers(x as Numeric, y as Numeric);
  if (Array.isArray(x) && Array.isArray(y)) return compareLists(x, y, keys);
  if (isRecord(x) && isRecord(y)) return compareDocuments(x, y, keys);
  if (typeof x === "string" && typeof y === "string") return compareTexts(x, y);
  return (
    Number((x as number) > (y as number)) -
    Number((x as number) < (y as number))
  );
}

export function same(a: unknown, b: unknown, keys: KeyOrder): boolean {
  if (a === b) return true;
  if (typeof a === "string" && typeof b === "string") return false;
  return compare(a, b, keys) === 0;
}

// What $gt and its like compare: two values of one kind. A number that is none
// has no order with the others.
export function orderOf(
  a: unknown,
  b: unknown,
  keys: KeyOrder,
): number | undefined {
  const left = read(a);
  const right = read(b);
  return left.kind === right.kind &&
    Number.isNaN(left.value) === Number.isNaN(right.value)
    ? compare(a, b, keys)
    : undefined;
}
