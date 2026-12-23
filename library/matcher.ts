import {
  bsonType,
  fieldOf,
  isRecord,
  isScalar,
  type KeyOrder,
  MISSING,
  orderOf,
  read,
  same,
} from "./bson.ts";

export type Condition = Readonly<Record<string, unknown>>;

export type Tester = (value: unknown) => boolean;

type Step = { readonly name: string; readonly index: number };

type Path = readonly Step[];

// From a document, or from the value a path stands at: whether one of the
// values the rest of the path reaches passes the test.
type Walk = (
  value: unknown,
  path: Path,
  at: number,
  test: Tester,
  spread: boolean,
) => boolean;

// Where an operator reads its values: along a path, or in one element of a
// list. Spread, a list is tried element by element, then whole.
type Look = (test: Tester, spread: boolean) => Tester;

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
const enter: Walk = (item, path, at, test, spread) => {
  if (isScalar(item)) return test(MISSING);
  const { name, index } = path[at];
  const child = Array.isArray(item)
    ? index >= 0 && index < item.length
      ? item[index]
      : MISSING
    : fieldOf(item as object, name);
  return reach(child, path, at + 1, test, spread);
};

// A path goes through the subdocuments of a list, never through its scalars nor
// its inner lists, and through the one element that the path names by its index.
const reach: Walk = (value, path, at, test, spread) => {
  const ended = at === path.length;
  if (!Array.isArray(value)) {
    return ended ? test(value) : enter(value, path, at, test, spread);
  }
  if (ended) return (spread && value.some((item) => test(item))) || test(value);
  const { index } = path[at];
  if (index >= 0 && index < value.length) {
    const named = value[index];
    const last = at + 1 === path.length;
    if (last && test(named)) return true;
    if (!last && !isScalar(named) && reach(named, path, at + 1, test, spread)) {
      return true;
    }
  }
  return value.some(
    (item) =>
      !isScalar(item) &&
      !Array.isArray(item) &&
      enter(item, path, at, test, spread),
  );
};

const along =
  (path: Path, walk: Walk): Look =>
  (test, spread) =>
  (value) =>
    walk(value, path, 0, test, spread);

const onElement: Look = (test) => test;

const opposite =
  (test: Tester): Tester =>
  (value) =>
    !test(value);

function every(tests: readonly Tester[]): Tester {
  return tests.length === 1
    ? tests[0]
    : (value) => tests.every((test) => test(value));
}

function some(tests: readonly Tester[]): Tester {
  return tests.length === 1
    ? tests[0]
    : (value) => tests.some((test) => test(value));
}

// `search` starts afresh each time, whatever the flags of the pattern.
function matching(pattern: RegExp): Tester {
  return (value) =>
    typeof value === "string"
      ? value.search(pattern) !== -1
      : value instanceof RegExp && String(value) === String(pattern);
}

function equalTo(operand: unknown, keys: KeyOrder): Tester {
  return operand instanceof RegExp
    ? matching(operand)
    : (value) => same(value, operand, keys);
}

function ordered(
  operand: unknown,
  look: Look,
  keys: KeyOrder,
  accepts: (order: number) => boolean,
): Tester {
  if (operand instanceof RegExp) {
    refuse("a pattern has no order and no opposite, use $not");
  }
  return look((value) => {
    const order = orderOf(value, operand, keys);
    return order !== undefined && accepts(order);
  }, true);
}

function oneOf(
  name: string,
  operand: unknown,
  look: Look,
  keys: KeyOrder,
): Tester {
  const values = Array.isArray(operand) ? operand : [operand];
  if (values.some(holdsOperators)) {
    refuse(`${name} takes values, not operators`);
  }
  return look(some(values.map((value) => equalTo(value, keys))), true);
}

function elements(operand: unknown, keys: KeyOrder): Tester {
  if (!isRecord(operand)) refuse("$elemMatch needs a condition");
  const [first] = Object.keys(operand);
  if (first?.startsWith("$") && !GROUPS.has(first)) {
    return operatorsTest(operand, onElement, keys);
  }
  const test = fieldsTest(operand, enter, keys);
  return (item) => !isScalar(item) && test(item);
}

function operatorTest(
  name: string,
  beside: Condition,
  look: Look,
  keys: KeyOrder,
): Tester {
  const operand = beside[name];
  switch (name) {
    case "$eq":
      return look((value) => same(value, operand, keys), true);
    case "$ne":
      if (operand instanceof RegExp) {
        refuse("a pattern has no order and no opposite, use $not");
      }
      return opposite(look((value) => same(value, operand, keys), true));
    case "$gt":
      return ordered(operand, look, keys, (order) => order > 0);
    case "$gte":
      return ordered(operand, look, keys, (order) => order >= 0);
    case "$lt":
      return ordered(operand, look, keys, (order) => order < 0);
    case "$lte":
      return ordered(operand, look, keys, (order) => order <= 0);
    case "$in":
      return oneOf(name, operand, look, keys);
    case "$nin":
      return opposite(oneOf(name, operand, look, keys));
    case "$all":
      if (!Array.isArray(operand)) refuse("$all needs a list");
      return operand.length === 0
        ? () => false
        : every(operand.map((item) => operandTest(item, look, keys)));
    case "$size":
      if (!Number.isInteger(operand) || Number(operand) < 0) {
        refuse("$size needs a count");
      }
      return look(
        (value) => Array.isArray(value) && value.length === operand,
        false,
      );
    case "$elemMatch": {
      const test = elements(operand, keys);
      return look(
        (value) => Array.isArray(value) && value.some((item) => test(item)),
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
      return opposite(operandTest(operand, look, keys));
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
function operatorsTest(
  operators: Condition,
  look: Look,
  keys: KeyOrder,
): Tester {
  return every(
    Object.keys(operators).map((name) =>
      operatorTest(name, operators, look, keys),
    ),
  );
}

function operandTest(operand: unknown, look: Look, keys: KeyOrder): Tester {
  return holdsOperators(operand)
    ? operatorsTest(operand, look, keys)
    : look(equalTo(operand, keys), true);
}

function groupTest(
  name: string,
  parts: unknown,
  walk: Walk,
  keys: KeyOrder,
): Tester {
  if (!Array.isArray(parts) || parts.length === 0) {
    refuse(`${name} needs a list of conditions`);
  }
  const tests = parts.map((part) => fieldsTest(part, walk, keys));
  if (name === "$and") return every(tests);
  return name === "$or" ? some(tests) : opposite(some(tests));
}

function fieldsTest(condition: unknown, walk: Walk, keys: KeyOrder): Tester {
  if (!isCondition(condition) || isScalar(condition)) {
    refuse("a condition is expected here");
  }
  return every(
    Object.entries(condition).map(([name, operand]) => {
      if (GROUPS.has(name)) return groupTest(name, operand, walk, keys);
      if (!name.startsWith("$")) {
        return operandTest(operand, along(pathOf(name), walk), keys);
      }
      // The input of a call may be a bare value, which has no field to name.
      if (walk === enter) refuse(`"${name}" needs a field`);
      return operatorTest(name, condition, along([], walk), keys);
    }),
  );
}

export function matcherOf(condition: unknown, keys: KeyOrder): Tester {
  return fieldsTest(condition, reach, keys);
}
