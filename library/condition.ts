import { bsonType, isRecord, same } from "./bson.ts";
import {
  type Condition,
  GROUPS,
  holdsOperators,
  isCondition,
  matcherOf,
  type Tester,
} from "./matcher.ts";

export { type Condition, isCondition, isRecord, type Tester };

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

export function conditionProblem(condition: unknown): string | null {
  try {
    inspect(condition, "$");
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const compiled = new Map<string, Tester>();

function buildCached(condition: unknown): Tester {
  const signature = JSON.stringify(condition);
  const known = compiled.get(signature);
  if (known) return known;
  const tester = matcherOf(JSON.parse(signature));
  if (compiled.size >= COMPILED_LIMIT) {
    const oldest = compiled.keys().next();
    if (!oldest.done) compiled.delete(oldest.value);
  }
  compiled.set(signature, tester);
  return tester;
}

export function prepareCondition(condition: unknown): () => Tester {
  const plain = inspect(condition, "$");
  let tester: Tester | undefined;
  return () => {
    tester ??= plain ? buildCached(condition) : matcherOf(condition);
    return tester;
  };
}

export function compileCondition(condition: unknown): Tester {
  return prepareCondition(condition)();
}

export function holds(condition: Condition, doc: unknown): boolean {
  return compileCondition(condition)(doc);
}

// The fields and the operators of a condition have no order, the values it
// compares with do: MongoDB tells { x, y } from { y, x }.
function sameCondition(a: unknown, b: unknown): boolean {
  if (!isCondition(a) || !isCondition(b)) return same(a, b);
  const names = Object.keys(a);
  return (
    names.length === Object.keys(b).length &&
    names.every((name) => {
      if (!Object.hasOwn(b, name)) return false;
      const [left, right] = [a[name], b[name]];
      if (GROUPS.has(name)) {
        return (
          Array.isArray(left) &&
          Array.isArray(right) &&
          left.length === right.length &&
          left.every((part, index) => sameCondition(part, right[index]))
        );
      }
      if (name === "$elemMatch") return sameCondition(left, right);
      const nests = name === "$not" || !name.startsWith("$");
      return nests ? sameOperand(left, right) : same(left, right);
    })
  );
}

function sameOperand(a: unknown, b: unknown): boolean {
  if (holdsOperators(a) || holdsOperators(b)) {
    return holdsOperators(a) && holdsOperators(b) && sameCondition(a, b);
  }
  return same(a, b);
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

function valueImplies(narrow: unknown, wide: unknown): boolean {
  if (sameOperand(narrow, wide)) return true;
  const allowed = acceptedValues(wide);
  const wanted = acceptedValues(narrow);
  if (allowed === undefined || wanted === undefined) return false;
  return wanted.every((value) =>
    allowed.some((candidate) => same(candidate, value)),
  );
}

export function implies(narrow: unknown, wide: unknown): boolean {
  if (wide === undefined) return true;
  if (!isCondition(wide) || !isCondition(narrow)) return false;
  const held = clausesOf(narrow);
  return clausesOf(wide).every(([field, value]) =>
    held.some(
      ([candidate, own]) =>
        candidate === field &&
        (field.startsWith("$")
          ? sameCondition({ [field]: own }, { [field]: value })
          : valueImplies(own, value)),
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
