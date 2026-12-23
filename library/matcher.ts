import {
  bsonType,
  fieldOf,
  isAmong,
  isRecord,
  isScalar,
  type KeyOrder,
  MISSING,
  orderOf,
  type Reading,
  read,
  same,
  sortedToFind,
} from "./bson.ts";

export type Condition = Readonly<Record<string, unknown>>;

export type Tester = (value: unknown) => boolean;

type Test = (value: unknown, reading: Reading) => boolean;

type Step = { readonly name: string; readonly index: number };

type Path = readonly Step[];

// From a document, or from the value a path stands at: whether one of the
// values the rest of the path reaches passes the test.
type Walk = (
  value: unknown,
  path: Path,
  at: number,
  test: Test,
  spread: boolean,
  reading: Reading,
) => boolean;

// Where an operator reads its values: along a path, or in one element of a
// list. Spread, a list is tried element by element, then whole.
type Look = (test: Test, spread: boolean) => Test;

export const GROUPS: ReadonlySet<string> = new Set(["$and", "$or", "$nor"]);

export const TYPES: ReadonlySet<unknown> = new Set([
  "number",
  "string",
  "bool",
  "array",
  "null",
  "date",
  "objectId",
  "object",
]);

const ARRAY_INDEX = /^(0|[1-9]\d*)$/;

// Above this many values, $in searches them in order instead of trying each.
const FEW = 32;

function refuse(problem: string): never {
  throw new Error(`Malformed condition: ${problem}`);
}

export function isCondition(value: unknown): value is Condition {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (
    prototype === Object.prototype ||
    prototype === null ||
    Object.keys(value).length > 0
  );
}

export function holdsOperators(value: unknown): value is Condition {
  return (
    isRecord(value) &&
    bsonType(value) === undefined &&
    Object.keys(value).some((key) => key.startsWith("$"))
  );
}

function pathOf(field: string): Path {
  return field.split(".").map((name) => ({
    name,
    index: ARRAY_INDEX.test(name) ? Number(name) : -1,
  }));
}

// Reads one name of a document. A list met here counts as a document whose
// names are its indexes, as MongoDB reads an element of $elemMatch.
const enter: Walk = (item, path, at, test, spread, reading) => {
  if (isScalar(item)) return test(MISSING, reading);
  const { name, index } = path[at];
  const child = Array.isArray(item)
    ? index >= 0 && index < item.length
      ? item[index]
      : MISSING
    : fieldOf(item as object, name, reading.keys);
  return reach(child, path, at + 1, test, spread, reading);
};

// A path goes through the subdocuments of a list, never through its scalars nor
// its inner lists, and through the one element that the path names by its index.
const reach: Walk = (value, path, at, test, spread, reading) => {
  const ended = at === path.length;
  if (!Array.isArray(value)) {
    return ended
      ? test(value, reading)
      : enter(value, path, at, test, spread, reading);
  }
  if (ended) {
    return (
      (spread && value.some((item) => test(item, reading))) ||
      test(value, reading)
    );
  }
  const { index } = path[at];
  if (index >= 0 && index < value.length) {
    const named = value[index];
    const passes =
      at + 1 === path.length
        ? test(named, reading)
        : !isScalar(named) && reach(named, path, at + 1, test, spread, reading);
    if (passes) return true;
  }
  return value.some(
    (item) =>
      !isScalar(item) &&
      !Array.isArray(item) &&
      enter(item, path, at, test, spread, reading),
  );
};

const along =
  (path: Path, walk: Walk): Look =>
  (test, spread) =>
  (value, reading) =>
    walk(value, path, 0, test, spread, reading);

const onElement: Look = (test) => test;

const opposite =
  (test: Test): Test =>
  (value, reading) =>
    !test(value, reading);

function every(tests: readonly Test[]): Test {
  return tests.length === 1
    ? tests[0]
    : (value, reading) => tests.every((test) => test(value, reading));
}

function some(tests: readonly Test[]): Test {
  return tests.length === 1
    ? tests[0]
    : (value, reading) => tests.some((test) => test(value, reading));
}

// `search` starts afresh each time, whatever the flags of the pattern.
function matching(pattern: RegExp): Test {
  return (value) =>
    typeof value === "string"
      ? value.search(pattern) !== -1
      : value instanceof RegExp && String(value) === String(pattern);
}

function equalTo(operand: unknown): Test {
  return operand instanceof RegExp
    ? matching(operand)
    : (value, reading) => same(value, operand, reading);
}

function equalToOne(values: readonly unknown[]): Test {
  if (values.length <= FEW) return some(values.map(equalTo));
  const patterns = some(
    values.filter((value) => value instanceof RegExp).map(equalTo),
  );
  const others = values.filter((value) => !(value instanceof RegExp));
  let sorted: readonly unknown[] | undefined;
  return (value, reading) => {
    sorted ??= sortedToFind(others, reading.keys);
    return isAmong(value, sorted, reading) || patterns(value, reading);
  };
}

function ordered(
  operand: unknown,
  look: Look,
  accepts: (order: number) => boolean,
): Test {
  if (operand instanceof RegExp) {
    refuse("a pattern has no order and no opposite, use $not");
  }
  return look((value, reading) => {
    const order = orderOf(value, operand, reading);
    return order !== undefined && accepts(order);
  }, true);
}

function oneOf(name: string, operand: unknown, look: Look): Test {
  const values = Array.isArray(operand) ? operand : [operand];
  if (values.some(holdsOperators)) {
    refuse(`${name} takes values, not operators`);
  }
  return look(equalToOne(values), true);
}

function elements(operand: unknown): Test {
  if (!isRecord(operand)) refuse("$elemMatch needs a condition");
  const [first] = Object.keys(operand);
  if (first?.startsWith("$") && !GROUPS.has(first)) {
    return operatorsTest(operand, onElement);
  }
  const test = fieldsTest(operand, enter);
  return (item, reading) => !isScalar(item) && test(item, reading);
}

function operatorTest(name: string, beside: Condition, look: Look): Test {
  const operand = beside[name];
  switch (name) {
    case "$eq":
      return look((value, reading) => same(value, operand, reading), true);
    case "$ne":
      if (operand instanceof RegExp) {
        refuse("a pattern has no order and no opposite, use $not");
      }
      return opposite(
        look((value, reading) => same(value, operand, reading), true),
      );
    case "$gt":
      return ordered(operand, look, (order) => order > 0);
    case "$gte":
      return ordered(operand, look, (order) => order >= 0);
    case "$lt":
      return ordered(operand, look, (order) => order < 0);
    case "$lte":
      return ordered(operand, look, (order) => order <= 0);
    case "$in":
      return oneOf(name, operand, look);
    case "$nin":
      return opposite(oneOf(name, operand, look));
    case "$all":
      if (!Array.isArray(operand)) refuse("$all needs a list");
      return operand.length === 0
        ? () => false
        : every(operand.map((item) => operandTest(item, look)));
    case "$size":
      if (!Number.isInteger(operand) || Number(operand) < 0) {
        refuse("$size needs a count");
      }
      return look(
        (value) => Array.isArray(value) && value.length === operand,
        false,
      );
    case "$elemMatch": {
      const test = elements(operand);
      return look(
        (value, reading) =>
          Array.isArray(value) && value.some((item) => test(item, reading)),
        false,
      );
    }
    case "$exists": {
      const present = look((value) => value !== MISSING, false);
      return operand ? present : opposite(present);
    }
    case "$type":
      if (!TYPES.has(operand)) {
        refuse(`$type is one of ${[...TYPES].join(", ")}`);
      }
      return look(
        (value) => value !== MISSING && read(value).kind === operand,
        true,
      );
    case "$not":
      if (!isScalar(operand) && !holdsOperators(operand)) {
        refuse("$not needs operators or a pattern");
      }
      return opposite(operandTest(operand, look));
    case "$regex": {
      const { $regex, $options } = beside;
      const pattern = new RegExp(
        $regex as string | RegExp,
        $options as string | undefined,
      );
      return look(matching(pattern), true);
    }
    case "$options":
      if (!Object.hasOwn(beside, "$regex")) refuse("$options needs a $regex");
      return () => true;
    default:
      refuse(`"${name}" does not belong beside a field's operators`);
  }
}

// Each operator reads the path on its own: two of them may be satisfied by two
// elements of one list.
function operatorsTest(operators: Condition, look: Look): Test {
  return every(
    Object.keys(operators).map((name) => operatorTest(name, operators, look)),
  );
}

function operandTest(operand: unknown, look: Look): Test {
  return holdsOperators(operand)
    ? operatorsTest(operand, look)
    : look(equalTo(operand), true);
}

function groupTest(name: string, parts: unknown, walk: Walk): Test {
  if (!Array.isArray(parts) || parts.length === 0) {
    refuse(`${name} needs a list of conditions`);
  }
  const tests = parts.map((part) => fieldsTest(part, walk));
  if (name === "$and") return every(tests);
  return name === "$or" ? some(tests) : opposite(some(tests));
}

function fieldsTest(condition: unknown, walk: Walk): Test {
  if (!isCondition(condition) || isScalar(condition)) {
    refuse("a condition is expected here");
  }
  return every(
    Object.entries(condition).map(([name, operand]) => {
      if (GROUPS.has(name)) return groupTest(name, operand, walk);
      if (!name.startsWith("$")) {
        return operandTest(operand, along(pathOf(name), walk));
      }
      // The input of a call may be a bare value, which has no field to name.
      if (walk === enter) refuse(`"${name}" needs a field`);
      return operatorTest(name, condition, along([], walk));
    }),
  );
}

export function matcherOf(condition: unknown, keys: KeyOrder): Tester {
  const test = fieldsTest(condition, reach);
  return (value) => test(value, { keys });
}
