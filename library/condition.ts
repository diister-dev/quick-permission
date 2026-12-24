import {
  bsonType,
  isRecord,
  type KeyOrder,
  type Reading,
  same,
} from "./bson.ts";
import {
  type Condition,
  GROUPS,
  holdsOperators,
  isCondition,
  matcherOf,
  type Tester,
} from "./matcher.ts";

export { type Condition, isCondition, isRecord, type KeyOrder, type Tester };

const OPERATORS: ReadonlySet<string> = new Set([
  "$eq",
  "$ne",
  "$in",
  "$nin",
  "$gt",
  "$gte",
  "$lt",
  "$lte",
  "$exists",
  "$type",
  "$and",
  "$or",
  "$nor",
  "$not",
  "$regex",
  "$options",
  "$all",
  "$elemMatch",
  "$size",
]);

const COMPILED_LIMIT = 512;

type Clause = readonly [field: string, value: unknown];

function isPlain(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isReadable(value: object): boolean {
  return (
    Object.keys(value).length > 0 ||
    value instanceof Date ||
    value instanceof RegExp ||
    ArrayBuffer.isView(value) ||
    bsonType(value) !== undefined
  );
}

export function isEmpty(condition: Condition | undefined): boolean {
  return condition === undefined || Object.keys(condition).length === 0;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => deepEqual(item, b[index]))
    );
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  if (a instanceof Date || b instanceof Date) {
    return (
      a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
    );
  }
  if (a instanceof RegExp || b instanceof RegExp) {
    return (
      a instanceof RegExp && b instanceof RegExp && String(a) === String(b)
    );
  }
  const keys = Object.keys(a);
  if (keys.length === 0 && !(isPlain(a) && isPlain(b))) return false;
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
  );
}

function inspect(value: unknown, path: string): boolean {
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value) && !Object.is(value, -0);
    case "object":
      break;
    case "undefined":
      throw new Error(
        `Undefined value at ${path}: use null, or leave the field out`,
      );
    default:
      return false;
  }
  if (value === null) return true;
  let plain = true;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      if (!inspect(item, `${path}[${index}]`)) plain = false;
    }
    return plain;
  }
  if (!isPlain(value)) {
    if (!isReadable(value)) {
      const kind = Object.prototype.toString.call(value).slice(8, -1);
      throw new Error(`Unreadable value at ${path}: a ${kind} has no field`);
    }
    plain = false;
  }
  for (const [key, nested] of Object.entries(value)) {
    if (key.startsWith("$") && !OPERATORS.has(key)) {
      throw new Error(
        `Forbidden operator at ${path}: "${key}". Allowed: ${[...OPERATORS].join(", ")}`,
      );
    }
    if (!inspect(nested, `${path}.${key}`)) plain = false;
  }
  return plain;
}

export function validateCondition(condition: unknown): void {
  inspect(condition, "$");
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function problemOf(read: () => unknown): string | null {
  try {
    read();
    return null;
  } catch (error) {
    return describeError(error);
  }
}

export function conditionProblem(condition: unknown): string | null {
  return problemOf(() => inspect(condition, "$"));
}

const compiled = new Map<string, Tester>();

function buildCached(condition: unknown, keys: KeyOrder): Tester {
  const text = JSON.stringify(condition);
  const signature = `${keys} ${text}`;
  const known = compiled.get(signature);
  if (known) return known;
  const tester = matcherOf(JSON.parse(text), keys);
  if (compiled.size >= COMPILED_LIMIT) {
    const oldest = compiled.keys().next();
    if (!oldest.done) compiled.delete(oldest.value);
  }
  compiled.set(signature, tester);
  return tester;
}

export function prepareCondition(
  condition: unknown,
  keys: KeyOrder = "kept",
): () => Tester {
  const plain = inspect(condition, "$");
  let tester: Tester | undefined;
  return () => {
    tester ??= plain
      ? buildCached(condition, keys)
      : matcherOf(condition, keys);
    return tester;
  };
}

export function compileCondition(
  condition: unknown,
  keys: KeyOrder = "kept",
): Tester {
  return prepareCondition(condition, keys)();
}

export function holds(
  condition: Condition,
  doc: unknown,
  keys: KeyOrder = "kept",
): boolean {
  return compileCondition(condition, keys)(doc);
}

// The fields and the operators of a condition never have an order. The keys of
// the values it compares with have one, or not, as when the condition is judged.
function sameCondition(a: unknown, b: unknown, reading: Reading): boolean {
  if (!isCondition(a) || !isCondition(b)) return same(a, b, reading);
  const names = Object.keys(a);
  return (
    names.length === Object.keys(b).length &&
    names.every((name) => {
      if (!Object.hasOwn(b, name)) return false;
      const [left, right] = [a[name], b[name]];
      const listed = GROUPS.has(name) || name === "$all";
      if (listed && Array.isArray(left) && Array.isArray(right)) {
        const alike = name === "$all" ? sameOperand : sameCondition;
        return (
          left.length === right.length &&
          left.every((part, index) => alike(part, right[index], reading))
        );
      }
      if (name === "$elemMatch") return sameCondition(left, right, reading);
      const nests = name === "$not" || !name.startsWith("$");
      return (nests ? sameOperand : same)(left, right, reading);
    })
  );
}

function sameOperand(a: unknown, b: unknown, reading: Reading): boolean {
  if (holdsOperators(a) && holdsOperators(b)) {
    return sameCondition(a, b, reading);
  }
  return !holdsOperators(a) && !holdsOperators(b) && same(a, b, reading);
}

function clausesOf(condition: Condition): Clause[] {
  const clauses: Clause[] = [];
  for (const [field, value] of Object.entries(condition)) {
    if (
      field === "$and" &&
      Array.isArray(value) &&
      value.length > 0 &&
      value.every(isCondition)
    ) {
      for (const part of value) clauses.push(...clausesOf(part));
    } else if (field === "$regex") {
      clauses.push([field, [value, condition.$options]]);
    } else {
      clauses.push([field, value]);
    }
  }
  return clauses;
}

function acceptedValues(value: unknown): readonly unknown[] | undefined {
  if (!holdsOperators(value)) return [value];
  const operators = Object.keys(value);
  if (operators.length !== 1) return undefined;
  // A pattern under $eq is a stored pattern, not the texts it matches.
  if (operators[0] === "$eq" && !(value.$eq instanceof RegExp)) {
    return [value.$eq];
  }
  return operators[0] === "$in" &&
    Array.isArray(value.$in) &&
    !value.$in.some(holdsOperators)
    ? value.$in
    : undefined;
}

function valueImplies(
  narrow: unknown,
  wide: unknown,
  reading: Reading,
): boolean {
  if (sameOperand(narrow, wide, reading)) return true;
  const allowed = acceptedValues(wide);
  const wanted = acceptedValues(narrow);
  if (allowed === undefined || wanted === undefined) return false;
  return wanted.every((value) =>
    allowed.some((candidate) => same(candidate, value, reading)),
  );
}

export function testProblem(condition: unknown, keys: KeyOrder): string | null {
  return problemOf(() => compileCondition(condition, keys));
}

// `keys` is the comparison both conditions are judged with. A condition that a
// check refuses implies nothing, and nothing implies it.
export function implies(
  narrow: unknown,
  wide: unknown,
  keys: KeyOrder = "kept",
): boolean {
  if (wide === undefined) return true;
  if (!isCondition(wide) || !isCondition(narrow)) return false;
  if (testProblem(wide, keys) !== null) return false;
  if (testProblem(narrow, keys) !== null) return false;
  const reading: Reading = { keys };
  const held = clausesOf(narrow);
  return clausesOf(wide).every(([field, value]) =>
    held.some(
      ([candidate, own]) =>
        candidate === field &&
        (field.startsWith("$")
          ? sameCondition({ [field]: own }, { [field]: value }, reading)
          : valueImplies(own, value, reading)),
    ),
  );
}

export function conjunction(required: Condition, existing: unknown): Condition {
  if (existing === undefined) return required;
  if (isRecord(existing) && implies(existing, required)) return existing;
  return { $and: [required, existing] };
}

export function together(
  fixed: Condition | undefined,
  extra: Condition,
): Condition {
  if (fixed === undefined || isEmpty(fixed)) return extra;
  if (isEmpty(extra)) return fixed;
  const collides = Object.keys(extra).some((field) => field in fixed);
  return collides ? { $and: [fixed, extra] } : { ...fixed, ...extra };
}

export function allOf(parts: readonly Condition[]): Condition {
  const present = parts.filter((part) => !isEmpty(part));
  if (present.length === 0) return {};
  return present.length === 1 ? present[0] : { $and: present };
}
