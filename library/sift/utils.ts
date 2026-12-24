// Vendored from sift.js (https://github.com/crcn/sift.js) — MIT licensed.
// `$where` operator removed (security: arbitrary code execution).

export type Key = string | number;
export type Comparator = (a: unknown, b: unknown) => boolean;

// The BSON type of a value the driver built. A document or a request body can
// hold a "_bsontype" key of its own: only one that a class gives counts.
export const bsonType = (value: object): string | undefined => {
  if (!("_bsontype" in value) || Object.hasOwn(value, "_bsontype")) {
    return undefined;
  }
  let owner: object | null = Object.getPrototypeOf(value);
  while (owner !== null && !Object.hasOwn(owner, "_bsontype")) {
    owner = Object.getPrototypeOf(owner);
  }
  const type = value._bsontype;
  const isClass =
    owner !== null &&
    typeof owner.constructor === "function" &&
    owner.constructor.prototype === owner;
  return isClass && typeof type === "string" ? type : undefined;
};

type Typed ={ readonly type: string; readonly value: unknown };

const BSON_NUMBERS: ReadonlySet<string | undefined> = new Set(["Long", "Int32", "Double"]);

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
  if (value instanceof RegExp) return { type: "regex", value: String(value) };
  const bson = bsonType(value);
  if (bson === "ObjectId" || bson === "ObjectID") {
    return { type: "id", value: String(value) };
  }
  if (BSON_NUMBERS.has(bson)) {
    return { type: "number", value: integerOrFloat(value) };
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
    const json = (value as { toJSON: () => unknown }).toJSON();
    return bson === undefined ? typed(json) : { type: bson, value: json };
  }
  return { type: "object", value };
};

// The order BSON gives to the types, as met inside a list or an object.
const TYPE_ORDER: readonly string[] = [
  "null",
  "number",
  "string",
  "object",
  "array",
  "Binary",
  "id",
  "boolean",
  "date",
  "Timestamp",
  "regex",
];

const compareInside = (a: unknown, b: unknown): number => {
  const left = TYPE_ORDER.indexOf(typed(a).type);
  const right = TYPE_ORDER.indexOf(typed(b).type);
  if (left !== right) return left - right;
  const order = orderOf(a, b);
  if (order !== undefined) return order;
  return Number(!Number.isNaN(a)) - Number(!Number.isNaN(b));
};

const compareFields = (a: object, b: object): number => {
  const left = Object.entries(a);
  const right = Object.entries(b);
  for (const [index, [name, value]] of left.entries()) {
    if (index >= right.length) return 1;
    const [other, against] = right[index];
    const types =
      TYPE_ORDER.indexOf(typed(value).type) -
      TYPE_ORDER.indexOf(typed(against).type);
    if (types !== 0) return types;
    if (name !== other) return name < other ? -1 : 1;
    const order = compareInside(value, against);
    if (order !== 0) return order;
  }
  return left.length - right.length;
};

// Below zero when a comes first, above when b does, undefined when the two have
// no order: they are of different types, or one is not a number.
export const orderOf = (a: unknown, b: unknown): number | undefined => {
  const left = typed(a);
  const right = typed(b);
  if (left.type !== right.type) return undefined;
  if (left.type === "array" || left.type === "object") {
    return compareFields(left.value as object, right.value as object);
  }
  if (equals(a, b)) return 0;
  const [x, y] = [left.value as number, right.value as number];
  if (x < y) return -1;
  return x > y ? 1 : undefined;
};

export const coercePotentiallyNull = (value: unknown): unknown =>
  value == null ? null : value;

export const isArray = (value: unknown): value is unknown[] =>
  Array.isArray(value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !isArray(value);

// Read from the prototype: a condition may name a field "constructor".
export const isVanillaObject = (value: unknown): boolean => {
  if (value == null || typeof value !== "object") return false;
  if (isArray(value)) return true;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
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
  if (isRecord(left.value) && isRecord(right.value)) {
    const objA = left.value;
    const objB = right.value;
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
