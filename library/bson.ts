// What a path reads where a document holds nothing. No data can hold it.
export const MISSING: unique symbol = Symbol("missing");

// How two objects are compared. MongoDB tells { x, y } from { y, x }: "kept" is
// for what a list also asks the server. "ignored" is for a request body, whose
// author chooses the order; a key set to undefined counts as missing there.
export type KeyOrder = "kept" | "ignored";

type Entries = { readonly list: [string, unknown][]; ready: boolean };

// One evaluation. It lists the keys of an object once, however many values the
// object is compared with: a client chooses the size of a body.
export type Reading = {
  readonly keys: KeyOrder;
  known?: Map<object, Entries>;
};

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
export function fieldOf(item: object, name: string, keys: KeyOrder): unknown {
  const own = Object.hasOwn(item, name);
  if (!own && name in Object.prototype) return MISSING;
  const value = (item as Record<string, unknown>)[name];
  if (keys === "ignored" && value === undefined) return MISSING;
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

type Comparison = (a: unknown, b: unknown, reading: Reading) => number;

function compareLists(
  a: readonly unknown[],
  b: readonly unknown[],
  reading: Reading,
  inside: Comparison,
): number {
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index++) {
    const order = inside(a[index], b[index], reading);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

function entriesOf(value: object, reading: Reading): Entries {
  reading.known ??= new Map();
  const known = reading.known.get(value);
  if (known !== undefined) return known;
  const list = Object.entries(value);
  const entries =
    reading.keys === "kept"
      ? { list, ready: true }
      : { list: list.filter(([, inner]) => inner !== undefined), ready: false };
  reading.known.set(value, entries);
  return entries;
}

function inOrder(value: object, reading: Reading): Entries["list"] {
  const entries = entriesOf(value, reading);
  if (!entries.ready) entries.list.sort(([a], [b]) => compareTexts(a, b));
  entries.ready = true;
  return entries.list;
}

function compareDocuments(
  a: object,
  b: object,
  reading: Reading,
  inside: Comparison,
): number {
  const left = inOrder(a, reading);
  const right = inOrder(b, reading);
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index++) {
    const [name, value] = left[index];
    const [other, against] = right[index];
    const order =
      compareKinds(read(value).kind, read(against).kind) ||
      compareTexts(name, other) ||
      inside(value, against, reading);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

// Below zero when a comes first in BSON's order, above when b does. `inside`
// orders what two lists or two objects hold.
function compare(
  a: unknown,
  b: unknown,
  reading: Reading,
  inside: Comparison = compare,
): number {
  const left = read(a);
  const right = read(b);
  if (left.kind !== right.kind) return compareKinds(left.kind, right.kind);
  if (left.kind === "null") return 0;
  const [x, y] = [left.value, right.value];
  if (left.kind === "number") return compareNumbers(x as Numeric, y as Numeric);
  if (Array.isArray(x) && Array.isArray(y)) {
    return compareLists(x, y, reading, inside);
  }
  if (isRecord(x) && isRecord(y)) {
    return compareDocuments(x, y, reading, inside);
  }
  if (typeof x === "string" && typeof y === "string") return compareTexts(x, y);
  return (
    Number((x as number) > (y as number)) -
    Number((x as number) < (y as number))
  );
}

function sizeOf(value: unknown, reading: Reading): number {
  if (isScalar(value)) return 0;
  const { kind, value: inner } = read(value);
  if (kind === "array") return (inner as unknown[]).length;
  return kind === "object"
    ? entriesOf(inner as object, reading).list.length
    : 0;
}

// An order that finds a value fast: the sizes of two objects come first, at
// every depth, and their keys are sorted only when they are as many. Zero is
// equality.
const compareToFind: Comparison = (a, b, reading) => {
  const sizes =
    typeof a === "object" || typeof b === "object"
      ? sizeOf(a, reading) - sizeOf(b, reading)
      : 0;
  return sizes || compare(a, b, reading, compareToFind);
};

export function same(a: unknown, b: unknown, reading: Reading): boolean {
  if (a === b) return true;
  if (typeof a === "string" && typeof b === "string") return false;
  return compareToFind(a, b, reading) === 0;
}

export function sortedToFind(
  values: readonly unknown[],
  keys: KeyOrder,
): readonly unknown[] {
  const reading: Reading = { keys };
  return [...values].sort((a, b) => compareToFind(a, b, reading));
}

export function isAmong(
  value: unknown,
  sorted: readonly unknown[],
  reading: Reading,
): boolean {
  let [low, high] = [0, sorted.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    const order = compareToFind(value, sorted[middle], reading);
    if (order === 0) return true;
    if (order < 0) high = middle;
    else low = middle + 1;
  }
  return false;
}

// What $gt and its like compare: two values of one kind. A number that is none
// has no order with the others.
export function orderOf(
  a: unknown,
  b: unknown,
  reading: Reading,
): number | undefined {
  const left = read(a);
  const right = read(b);
  return left.kind === right.kind &&
    Number.isNaN(left.value) === Number.isNaN(right.value)
    ? compare(a, b, reading)
    : undefined;
}
