import { test } from "node:test";
import { Decimal128, Long } from "mongodb";
import { type Condition, holds, implies } from "../condition/condition.ts";
import { assert, assertEquals, assertThrows } from "./+assert.ts";

test("a value is compared with its keys in order, as MongoDB does", () => {
  const condition = { size: { x: 1, y: 2 } };
  assertEquals(holds(condition, { size: { x: 1, y: 2 } }), true);
  assertEquals(holds(condition, { size: { y: 2, x: 1 } }), false);
  assertEquals(implies(condition, { size: { y: 2, x: 1 } }), false);
  assertEquals(
    implies({ size: { $lt: 5, $gt: 1 } }, { size: { $gt: 1, $lt: 5 } }),
    true,
  );
  assertEquals(
    implies({ $nor: [{ a: 1, b: 2 }] }, { $nor: [{ b: 2, a: 1 }] }),
    true,
  );
});

test("$eq compares with a stored pattern, a bare pattern matches texts", () => {
  assertEquals(holds({ name: /a/ }, { name: "ada" }), true);
  assertEquals(holds({ name: /a/ }, { name: /a/ }), true);
  assertEquals(holds({ name: { $eq: /a/ } }, { name: "ada" }), false);
  assertEquals(holds({ name: { $eq: /a/ } }, { name: /a/ }), true);
  assertEquals(implies({ name: /a/ }, { name: { $eq: /a/ } }), false);
  assertEquals(implies({ name: { $eq: /a/ } }, { name: { $eq: /a/ } }), true);
});

test("a pattern with a state answers the same twice", () => {
  for (const pattern of [/a/g, /a/y, /a/gy]) {
    for (const condition of [{ n: pattern }, { n: { $regex: pattern } }]) {
      assertEquals(holds(condition, { n: "aa" }), true);
      assertEquals(holds(condition, { n: "aa" }), true);
      pattern.lastIndex = 2;
      assertEquals(holds(condition, { n: "aa" }), true);
      pattern.lastIndex = 0;
    }
  }
});

test("decimals are compared exactly", () => {
  const tenth = { price: Decimal128.fromString("0.1") };
  assertEquals(holds({ price: { $gte: 0.1 } }, tenth), false);
  assertEquals(holds({ price: { $ne: 0.1 } }, tenth), true);
  assertEquals(holds({ price: Decimal128.fromString("0.10") }, tenth), true);
  const big = { price: Decimal128.fromString("9007199254740993") };
  assertEquals(holds({ price: 9007199254740992 }, big), false);
  assertEquals(
    holds({ price: Long.fromString("9007199254740993") }, big),
    true,
  );
  assertEquals(holds({ price: { $lt: Number.POSITIVE_INFINITY } }, big), true);
});

test("texts are ordered by code point", () => {
  assertEquals(holds({ name: { $gt: "\uFFFD" } }, { name: "\u{1F600}" }), true);
  assertEquals(holds({ name: { $lt: "\u{1F600}" } }, { name: "\uFFFD" }), true);
  assertEquals(holds({ name: { $gt: "a" } }, { name: "ab" }), true);
});

test("a group inside $elemMatch reads an inner list as one element", () => {
  const grid = [[{ x: 1 }], 2];
  assertEquals(holds({ grid: { $elemMatch: { x: 1 } } }, { grid }), false);
  assertEquals(
    holds({ grid: { $elemMatch: { $or: [{ x: 1 }] } } }, { grid }),
    false,
  );
  assertEquals(
    holds({ grid: { $elemMatch: { $or: [{ "0.x": 1 }] } } }, { grid }),
    true,
  );
});

test("a list given as the document is read element by element", () => {
  const bodies = [{ role: "member" }, { role: "admin" }];
  assertEquals(holds({ role: { $ne: "admin" } }, bodies), false);
  assertEquals(holds({ role: "admin" }, bodies), true);
});

const REFUSED: readonly Condition[] = [
  { role: { $size: "1" } },
  { role: { $size: -1 } },
  { role: { $type: "text" } },
  { role: { $options: "i" } },
  { role: { $in: [{ $gt: 1 }] } },
  { role: { $all: 1 } },
  { role: { $ne: /a/ } },
  { role: { $gte: /a/ } },
  { role: { $not: {} } },
  { role: { $not: { inner: 1 } } },
  { role: { $elemMatch: null } },
  { role: { $elemMatch: { $or: [{ $eq: 1 }] } } },
  { role: { $or: [{ $eq: 1 }] } },
  { role: { $eq: 1, other: 2 } },
  { $or: [] },
  { $and: [1] },
  { $and: [new Date(0)] },
];

test("a condition with an unreadable part never holds, however it is nested", () => {
  for (const [index, odd] of REFUSED.entries()) {
    const nested: Condition[] = [
      odd,
      { $nor: [odd] },
      { $or: [{}, odd] },
      { $nor: [{ $and: [{ role: 2 }, odd] }] },
      { list: { $not: { $elemMatch: odd } } },
      { list: { $elemMatch: { $nor: [odd] } } },
    ];
    if ("role" in odd) nested.push({ role: { $not: odd.role } });
    for (const condition of nested) {
      assertThrows(() => holds(condition, { role: 1, list: [{}] }));
    }
    assertEquals(implies({ role: 1 }, odd), false, `case ${index}`);
    assertEquals(implies({}, odd), false, `case ${index}`);
    assertEquals(implies(odd, odd, "ignored"), false, `case ${index}`);
  }
});

test("implies: a condition a check refuses hands nothing out", () => {
  const cases = [
    [{ $regex: "x", $options: "i" }, { $options: "i" }],
    [{ $regex: "x", $options: "i" }, { $and: [{ $options: "i" }] }],
    [{ role: { $size: 1 } }, { role: { $size: 1n } }],
    [{ role: 1, $nor: [{ a: { $size: -1 } }] }, { role: 1 }],
  ];
  for (const [narrow, wide] of cases) {
    assertEquals(implies(narrow, wide, "ignored"), false);
    assertEquals(implies(narrow, wide), false);
  }
});

test("an invalid date is equal to no other date", () => {
  const invalid = { at: new Date(Number.NaN) };
  assertEquals(holds({ at: new Date(1) }, invalid), false);
  assertEquals(holds({ at: { $in: [new Date(1)] } }, invalid), false);
  assertEquals(holds({ at: { $ne: new Date(1) } }, invalid), true);
  assertEquals(holds({ at: { $gte: new Date(1) } }, invalid), false);
});

test("a long $in finds the values that a short one does", () => {
  const values: unknown[] = [
    ...Array.from({ length: 30 }, (_, index) => index - 5),
    ...["a", "", "\u{1F600}", null, true, false, Number.NaN, /^b/, 3n],
    ...[new Date(1), new Date(2), Long.fromNumber(40), [], [1], [1, 2]],
    ...[{}, { x: 1 }, { x: 1, y: 2 }, { y: 2 }, { x: { y: [1] } }],
  ];
  const sent: unknown[] = [
    ...values,
    ...[-6, 25, 40, 1.5, "b", "bc", "ab", { y: 2, x: 1 }, { x: 2 }, [2, 1]],
    ...[[[1, 2]], { x: undefined }, new Date(3), [{ x: 1 }], undefined],
  ];
  for (const keys of ["kept", "ignored"] as const) {
    for (const value of sent) {
      const one = values.some((item) => holds({ v: item }, { v: value }, keys));
      assertEquals(holds({ v: { $in: values } }, { v: value }, keys), one);
      assertEquals(holds({ v: { $nin: values } }, { v: value }, keys), !one);
    }
  }
});

test("implies: a shorter list of dates is narrower", () => {
  const [first, second] = [new Date(1), new Date(2)];
  const both = { at: { $in: [first, second] } };
  assertEquals(implies({ at: { $in: [new Date(1)] } }, both), true);
  assertEquals(implies({ at: new Date(2) }, both), true);
  assertEquals(implies(both, { at: { $in: [first] } }), false);
});

test("implies: the options of a pattern on a bare value count", () => {
  const loose = { $regex: "^a", $options: "i" };
  assertEquals(holds(loose, "Ada"), true);
  assertEquals(holds({ $regex: "^a" }, "Ada"), false);
  assertEquals(implies(loose, { $regex: "^a" }), false);
  assertEquals(implies(loose, { ...loose }), true);
});

test("a field given by a class counts, a method does not", () => {
  class Page {
    readonly #status = "draft";
    get status(): string {
      return this.#status;
    }
    publish(): void {}
  }
  assertEquals(holds({ status: { $ne: "draft" } }, new Page()), false);
  assertEquals(holds({ status: { $exists: true } }, new Page()), true);
  assertEquals(holds({ publish: { $exists: true } }, new Page()), false);
  assertEquals(holds({ toString: { $exists: true } }, {}), false);
  assert(holds({ toString: 1 }, JSON.parse('{"toString":1}')));
});
