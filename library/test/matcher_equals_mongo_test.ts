import process from "node:process";
import { test } from "node:test";
import { inspect } from "node:util";
import {
  Binary,
  Decimal128,
  Double,
  Long,
  MongoClient,
  ObjectId,
  Timestamp,
} from "mongodb";
import { type Condition, compileCondition } from "../condition/condition.ts";
import { shapeProblem } from "../condition/shape.ts";
import { assert, assertEquals } from "./+assert.ts";

const MONGO_URL =
  process.env.MONGO_URL ?? "mongodb://localhost:27017/?directConnection=true";
const SEED = Number(process.env.QP_SEED ?? 1);
const QUERIES = Number(process.env.QP_QUERIES ?? 1500);
const DOCUMENTS = 40;
const LIMIT = { timeout: 60_000 };

type Fields = Record<string, unknown>;

let state = SEED;
function next(): number {
  state = (state + 0x6d2b79f5) | 0;
  let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
}
const chance = (odds: number): boolean => next() < odds;
const pick = <T>(from: readonly T[]): T =>
  from[Math.floor(next() * from.length)];
const some = <T>(most: number, make: () => T): T[] =>
  Array.from({ length: Math.floor(next() * (most + 1)) }, make);

const HEX = "64b000000000000000000001";
const PATTERNS = [/a/, /^b/i];
const SCALARS = [
  null,
  0,
  1,
  2,
  1.5,
  Number.NaN,
  "",
  "a",
  "ab",
  "b",
  HEX,
  "\u{1F600}",
  "\uFFFD",
  true,
  false,
  new Date(0),
  new Date(1),
  new ObjectId(HEX),
  Long.fromNumber(1),
  Long.fromString("9007199254740993"),
  new Double(1),
  0.1,
  Decimal128.fromString("0.1"),
  Decimal128.fromString("1.0"),
  Decimal128.fromString("Infinity"),
  new Binary(Buffer.from("a")),
  new Binary(Buffer.from("ab"), 5),
  new Timestamp({ t: 1, i: 1 }),
];
// The driver leaves a list stored under a name of Object.prototype undecoded:
// those names stand in conditions alone.
const NAMES = [..."aabbcc01", "2", "10", "01", "length"];
const HOSTILE = ["constructor", "__proto__", "toString", "_bsontype"];

const scalar = (): unknown => pick(SCALARS);
const stored = (): unknown => (chance(0.05) ? pick(PATTERNS) : scalar());
const fields = (depth: number, leaf: () => unknown): Fields =>
  Object.fromEntries(some(3, () => [pick(NAMES), nested(depth - 1, leaf)]));
function nested(depth: number, leaf: () => unknown): unknown {
  if (depth === 0 || chance(0.4)) return leaf();
  return chance(0.55)
    ? some(3, () => nested(depth - 1, leaf))
    : fields(depth, leaf);
}

const known: unknown[] = [];
function gather(value: unknown): void {
  const plain =
    value !== null &&
    typeof value === "object" &&
    (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype);
  if (plain) for (const inner of Object.values(value)) gather(inner);
  if (!inspect(value, { depth: 9 }).includes("/")) known.push(value);
}

function operand(): unknown {
  if (chance(0.5)) return chance(0.7) ? scalar() : nested(2, scalar);
  const found = pick(known);
  if (Array.isArray(found)) return chance(0.3) ? found.toReversed() : found;
  return found !== null &&
    typeof found === "object" &&
    Object.getPrototypeOf(found) === Object.prototype &&
    chance(0.3)
    ? Object.fromEntries(Object.entries(found).reverse())
    : found;
}
const listed = (): unknown => (chance(0.1) ? pick(PATTERNS) : operand());

function operators(depth: number): Fields {
  const inner = Math.max(0, depth - 1);
  const one = pick<() => Fields>([
    () => ({ [pick(["$eq", "$ne"])]: operand() }),
    () => ({ [pick(["$gt", "$gte", "$lt", "$lte"])]: operand() }),
    () => ({ [pick(["$in", "$nin", "$all"])]: some(3, listed) }),
    () => ({ [pick(["$in", "$nin"])]: some(60, listed) }),
    () => ({ $size: pick([0, 1, 2]) }),
    () => ({ $exists: chance(0.5) }),
    () => ({
      $type: pick(["number", "string", "array", "null", "date", "object"]),
    }),
    () => ({ $regex: pick(["a", "^B"]), $options: pick(["", "i"]) }),
    () => ({ $eq: pick(PATTERNS) }),
    () => ({ $not: depth > 0 ? operators(inner) : pick(PATTERNS) }),
    () => ({ $elemMatch: elementOf(inner) }),
    () => ({ $elemMatch: elementOf(inner) }),
    () => ({ $all: some(2, () => ({ $elemMatch: elementOf(inner) })) }),
  ])();
  return chance(0.2) && depth > 0 ? { ...one, ...operators(0) } : one;
}
const elementOf = (depth: number): Fields =>
  chance(0.5) ? operators(depth) : conditionOf(depth);

function conditionOf(depth: number): Fields {
  if (depth > 0 && chance(0.3)) {
    const parts = [conditionOf(depth - 1), ...some(1, () => conditionOf(0))];
    return { [pick(["$and", "$or", "$nor"])]: parts };
  }
  const path = [...some(2, () => pick(NAMES)), pick(NAMES)];
  if (chance(0.03)) path[path.length - 1] = pick(HOSTILE);
  return { [path.join(".")]: chance(0.25) ? listed() : operators(depth) };
}

test(
  "on random nested lists and types, the matcher and MongoDB agree",
  LIMIT,
  async () => {
    const client = new MongoClient(MONGO_URL);
    await client.connect();
    const db = client.db(`qp_matcher_${process.pid}_${SEED}`);
    try {
      await db.dropDatabase();
      const rows = db.collection<{ _id: number }>("rows");
      await rows.insertMany(
        Array.from({ length: DOCUMENTS }, (_, _id) => ({
          ...fields(4, stored),
          _id,
        })),
      );
      const documents = await rows.find().sort({ _id: 1 }).toArray();
      for (const { _id, ...document } of documents) gather(document);
      let held = 0;
      let asked = 0;
      while (asked < QUERIES) {
        const condition: Condition = conditionOf(3);
        if (shapeProblem(condition) !== null) continue;
        asked++;
        const found = await rows
          .find(condition, { projection: { _id: 1 } })
          .sort({ _id: 1 })
          .toArray();
        const matches = compileCondition(condition);
        held += found.length;
        assertEquals(
          documents.filter(matches).map((row) => row._id),
          found.map((row) => row._id),
          `QP_SEED=${SEED}: ${inspect(condition, { depth: 12 })}`,
        );
      }
      assert(held > QUERIES, "the conditions hardly ever held");
    } finally {
      await db.dropDatabase();
      await client.close();
    }
  },
);
