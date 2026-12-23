import { type Condition, isCondition, isRecord } from "./condition.ts";
import { bsonType } from "./sift/utils.ts";

const GROUPS: ReadonlySet<string> = new Set(["$and", "$or", "$nor"]);
const ORDERINGS: ReadonlySet<string> = new Set(["$gt", "$gte", "$lt", "$lte"]);
const TYPES: ReadonlySet<unknown> = new Set([
  "number",
  "string",
  "bool",
  "array",
  "null",
  "date",
  "objectId",
  "object",
]);

const DEEPEST = 50;
const LONGEST_PATTERN = 32_000;
const UNSHARED_SYNTAX: readonly RegExp[] = [
  /\[\^?\]/,
  /\[[^\]]*\[[.=:]/,
  /\[[^\]]*(\\[dDsSwW]-[^\]]|[^\]]-\\[dDsSwW])/,
  /\\(?![bBdDfnrsStvwW]|x[\da-fA-F]{2}|k<)[a-zA-Z]/,
  /\(\?<[=!][^)]*[*+?{|]/,
  /\(\?<(?![=!]|[a-zA-Z_]\w*>)/,
];

type Place = { readonly path: string; readonly depth: number };

function fail({ path }: Place, problem: string): never {
  throw new Error(`Malformed condition at ${path}: ${problem}`);
}

function under(place: Place, step: string | number): Place {
  if (place.depth >= DEEPEST) fail(place, `deeper than ${DEEPEST} levels`);
  return { path: `${place.path}.${step}`, depth: place.depth + 1 };
}

function isBson(value: object): boolean {
  return bsonType(value) !== undefined;
}

function holdsOperators(value: unknown): value is Condition {
  return (
    isRecord(value) &&
    !isBson(value) &&
    Object.keys(value).some((key) => key.startsWith("$"))
  );
}

function checkName(name: string, at: Place): void {
  if (name.includes("\0")) fail(at, "a field name holds a null byte");
  if (name === "_bsontype") fail(at, "the driver keeps this name for itself");
}

function checkPattern(source: string, flags: string, at: Place): void {
  if (source.includes("\0")) fail(at, "a pattern holds a null byte");
  if (source.length > LONGEST_PATTERN) fail(at, "the pattern is too long");
  if (!/^[imsu]*$/.test(flags)) fail(at, `unknown pattern options "${flags}"`);
  new RegExp(source, flags);
  const syntax = source.replace(/\\[^a-zA-Z0-9]/g, "_");
  const groups = syntax.match(/\((?!\?)|\(\?<(?![=!])/g)?.length ?? 0;
  const references = [...syntax.matchAll(/\\([1-9]\d*)/g)];
  if (
    UNSHARED_SYNTAX.some((unshared) => unshared.test(syntax)) ||
    references.some(([, group]) => Number(group) > groups)
  ) {
    fail(at, "MongoDB does not read this pattern syntax as JavaScript does");
  }
}

function checkValue(value: unknown, at: Place): void {
  if (typeof value === "function" || typeof value === "symbol") {
    fail(at, `a ${typeof value} is no value`);
  }
  if (typeof value === "bigint" && BigInt.asIntN(64, value) !== value) {
    fail(at, "the integer does not fit in 64 bits");
  }
  if (value === null || typeof value !== "object") return;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) fail(at, "the date is invalid");
    return;
  }
  if (value instanceof RegExp) {
    checkPattern(value.source, value.flags, at);
    return;
  }
  if (isBson(value) || ArrayBuffer.isView(value)) return;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      checkValue(item, under(at, index));
    }
    return;
  }
  if (!isCondition(value)) fail(at, "this object holds no readable value");
  for (const [name, nested] of Object.entries(value)) {
    checkName(name, at);
    checkValue(nested, under(at, name));
  }
}

function checkList(operator: string, value: unknown, at: Place): void {
  if (!Array.isArray(value)) fail(at, `${operator} needs a list`);
  const nested = value.filter(holdsOperators);
  const matches =
    operator === "$all" &&
    nested.length === value.length &&
    nested.every((item) => Object.keys(item).join() === "$elemMatch");
  if (nested.length > 0 && !matches) {
    fail(at, `${operator} takes values, not operators`);
  }
  for (const [index, item] of value.entries()) {
    if (matches) checkOperators(item, under(at, index));
    else checkValue(item, under(at, index));
  }
}

function checkRegex(operators: Condition, at: Place): void {
  const { $regex, $options = "" } = operators;
  if (typeof $options !== "string") fail(at, "$options needs a text");
  if (typeof $regex === "string") checkPattern($regex, $options, at);
  else if (!($regex instanceof RegExp)) fail(at, "$regex needs a pattern");
  else if ($options !== "" && $regex.flags !== "") {
    fail(at, "the pattern has options of its own");
  } else checkPattern($regex.source, $options || $regex.flags, at);
}

function checkElements(value: unknown, at: Place): void {
  const [first] = isRecord(value) ? Object.keys(value) : [];
  if (first?.startsWith("$") && !GROUPS.has(first)) checkOperators(value, at);
  else checkFields(value, at);
}

function checkOperators(value: unknown, at: Place): void {
  if (!holdsOperators(value)) fail(at, "operators are expected here");
  for (const [operator, operand] of Object.entries(value)) {
    const here = under(at, operator);
    if (ORDERINGS.has(operator) || operator === "$eq" || operator === "$ne") {
      if (operand instanceof RegExp) fail(here, "use $regex for a pattern");
      checkValue(operand, here);
      const whole = Array.isArray(operand) || isRecord(operand);
      const single = operand instanceof Date || (whole && isBson(operand));
      if (ORDERINGS.has(operator) && whole && !single) {
        fail(here, "only single values have an order");
      }
    } else if (["$in", "$nin", "$all"].includes(operator)) {
      checkList(operator, operand, here);
    } else if (operator === "$not") {
      if (operand instanceof RegExp) checkValue(operand, here);
      else checkOperators(operand, here);
    } else if (operator === "$elemMatch") {
      checkElements(operand, here);
    } else if (operator === "$size") {
      if (!Number.isInteger(operand) || Number(operand) < 0) {
        fail(here, "$size needs a count");
      }
    } else if (operator === "$exists") {
      if (![true, false, 0, 1].includes(operand as boolean)) {
        fail(here, "$exists needs true or false");
      }
    } else if (operator === "$type") {
      if (!TYPES.has(operand)) {
        fail(here, `$type is one of ${[...TYPES].join(", ")}`);
      }
    } else if (operator === "$regex" || operator === "$options") {
      checkRegex(value, here);
    } else {
      fail(here, `"${operator}" does not belong beside a field's operators`);
    }
  }
}

function checkFields(value: unknown, at: Place): void {
  if (!isCondition(value) || isBson(value) || value instanceof Date) {
    fail(at, "a condition is expected here");
  }
  for (const [name, operand] of Object.entries(value)) {
    const here = under(at, name);
    if (GROUPS.has(name)) {
      if (!Array.isArray(operand) || operand.length === 0) {
        fail(here, `${name} needs a list of conditions`);
      }
      for (const [index, part] of operand.entries()) {
        checkFields(part, under(here, index));
      }
    } else if (name.startsWith("$")) {
      fail(here, `"${name}" needs a field`);
    } else {
      checkName(name, here);
      if (holdsOperators(operand)) checkOperators(operand, here);
      else checkValue(operand, here);
    }
  }
}

function problemOf(check: () => void): string | null {
  try {
    check();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

// A list hands every grant's condition to MongoDB in one query: one that the
// database cannot read, or reads otherwise than a check, is refused up front.
export function shapeProblem(condition: unknown): string | null {
  return problemOf(() => checkFields(condition, { path: "$", depth: 0 }));
}

export function inputShapeProblem(condition: unknown): string | null {
  return problemOf(() => checkElements(condition, { path: "$", depth: 0 }));
}
