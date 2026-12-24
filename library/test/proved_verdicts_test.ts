import { readFileSync } from "node:fs";
import process from "node:process";
import { test } from "node:test";
import { MongoClient, ObjectId } from "mongodb";
import {
  type Condition,
  holds,
  implies,
  type KeyOrder,
} from "../condition/condition.ts";
import { shapeProblem } from "../condition/shape.ts";
import { assert, assertEquals } from "./+assert.ts";

const MONGO_URL =
  process.env.MONGO_URL ?? "mongodb://localhost:27017/?directConnection=true";

// The rule of conditions is written and proved in a proof assistant. It computed
// the verdict of each line of this file: a matcher that differs breaks the rule.
const VECTORS =
  process.env.QP_VECTORS ?? new URL("./+vectors.jsonl", import.meta.url);

type Match = {
  condition: Condition;
  value: unknown;
  holds: boolean;
  asInput: boolean;
};
type Implication = {
  narrow: Condition;
  wide: Condition;
  implies: boolean;
  asInput: boolean;
};

const PATTERNS = [/a/, /b$/];
const IDS = ["64b000000000000000000001", "64b000000000000000000002"];

function decoded(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(decoded);
  if ("@" in value) {
    const { "@": kind, of } = value as { "@": string; of: number };
    if (kind === "nan") return Number.NaN;
    if (kind === "date") return new Date(of);
    return kind === "id" ? new ObjectId(IDS[of]) : PATTERNS[of];
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, inner]) => [name, decoded(inner)]),
  );
}

const cases = readFileSync(VECTORS, "utf8")
  .trimEnd()
  .split("\n")
  .map((line) => decoded(JSON.parse(line)) as Match | Implication);
const matches = cases.filter((one) => "value" in one);
const implications = cases.filter((one) => "narrow" in one);

function answer(
  condition: Condition,
  value: unknown,
  keys: KeyOrder,
): boolean | "refused" {
  try {
    return holds(condition, value, keys);
  } catch {
    return "refused";
  }
}

test("the matcher gives the verdicts of the proved rule", () => {
  let held = 0;
  let refused = 0;
  let turned = 0;
  for (const [index, one] of matches.entries()) {
    const given = answer(one.condition, one.value, "kept");
    const input = answer(one.condition, one.value, "ignored");
    if (given === true) held++;
    if (given === "refused") refused++;
    if (given !== input) turned++;
    assertEquals(given === true, one.holds, `line ${index + 1}`);
    assertEquals(input === true, one.asInput, `line ${index + 1}, as input`);
  }
  assert(
    held > 200 && refused > 30 && turned > 5,
    `${[held, refused, turned]}`,
  );
});

test("implies gives the verdicts of the proved comparison", () => {
  let implied = 0;
  for (const [index, one] of implications.entries()) {
    if (one.implies) implied++;
    const line = `line ${matches.length + index + 1}`;
    assertEquals(implies(one.narrow, one.wide), one.implies, line);
    assertEquals(
      implies(one.narrow, one.wide, "ignored"),
      one.asInput,
      `${line}, as input`,
    );
  }
  assert(implied > 100 && implied < implications.length - 100, `${implied}`);
});

test("MongoDB gives the verdicts of the proved rule", {
  timeout: 60_000,
}, async () => {
  const client = new MongoClient(MONGO_URL);
  await client.connect();
  const db = client.db(`qp_model_${process.pid}`);
  try {
    await db.dropDatabase();
    const rows = db.collection<{ _id: number }>("rows");
    const sent = matches.flatMap((one, index) =>
      shapeProblem(one.condition) === null &&
      one.value !== null &&
      typeof one.value === "object" &&
      Object.getPrototypeOf(one.value) === Object.prototype
        ? [{ ...one, index }]
        : [],
    );
    assert(sent.length > matches.length / 2);
    await rows.insertMany(
      sent.map(({ index, value }) => ({ _id: index, ...(value as object) })),
    );
    for (const { index, condition, holds: expected } of sent) {
      const filter = { $and: [{ _id: index }, condition] };
      assertEquals(
        (await rows.countDocuments(filter)) === 1,
        expected,
        `line ${index + 1}`,
      );
    }
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});
