import { test } from "node:test";
import {
  type Condition,
  conditionProblem,
  holds,
  implies,
} from "../condition/condition.ts";
import {
  action,
  createSystem,
  entity,
  type Grant,
  permissions,
} from "../mod.ts";
import { assert, assertEquals } from "./+assert.ts";

const exposition = entity("exposition", {});
const organization = exposition.child("expo_organization", {});
const invitations = permissions(organization, "invitations", {
  create: action({ input: true }),
});

const ON = ["exposition:e1", "expo_organization:o1"] as const;

function contextWith(grants: readonly Grant[]) {
  return createSystem({
    permissions: [invitations],
    providers: [() => grants],
  }).context({ subject: { id: "user:1" } });
}

test("input: a body cannot pass itself off as a database value", async () => {
  const body = (text: string): unknown => JSON.parse(text);
  const cases = [
    [{ role: { $ne: "admin" } }, '{"_bsontype":"x","role":"admin"}'],
    [{ role: { $nin: ["admin"] } }, '{"_bsontype":"x","role":"admin"}'],
    [{ $nor: [{ role: "admin" }] }, '{"_bsontype":"x","role":"admin"}'],
    [{ role: { $exists: false } }, '{"_bsontype":"x","role":"admin"}'],
    [
      { "authors.id": { $nin: ["bob"] } },
      '{"authors":[{"_bsontype":"x","id":"bob"}]}',
    ],
    [
      { org: { $not: { $elemMatch: { id: 7 } } } },
      '{"org":[{"_bsontype":"Long","id":7}]}',
    ],
  ] as const;
  for (const [condition, text] of cases) {
    const ctx = contextWith([
      invitations.grant("create", { on: ON, input: condition }),
    ]);
    const copied = Object.assign(
      {},
      body(text.replace('{"_bsontype":"x"', '{"__proto__":{"_bsontype":"x"}')),
    );
    for (const input of [body(text), copied]) {
      const answer = await ctx.check("invitations.create", ...ON, { input });
      assertEquals(answer.ok, false, text);
    }
  }
});

test("input: a key the condition does not name never changes the answer", () => {
  let state = 7;
  const below = (count: number): number => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * count);
  };
  const pick = <T>(items: readonly T[]): T => items[below(items.length)];
  const NAMES = ["role", "org", "id", "authors"];
  const VALUES = ["admin", "bob", "", 0, 7, true, null];
  const HOSTILE = [
    "_bsontype",
    "__proto__",
    "constructor",
    "prototype",
    "toJSON",
    "toString",
    "valueOf",
    "hasOwnProperty",
    "length",
    "0",
    "then",
    "$eq",
    "$ne",
    "extra",
  ];
  const CLAIMS = ["ObjectId", "Long", "x", 0, null, { _bsontype: "Long" }, []];

  const anyValue = (depth: number): unknown => {
    const kind = depth === 0 ? 0 : below(4);
    if (kind < 2) return pick(VALUES);
    if (kind === 2) {
      return Array.from({ length: below(3) }, () => anyValue(depth - 1));
    }
    return bodyOf(depth - 1);
  };
  const bodyOf = (depth: number): Record<string, unknown> =>
    Object.fromEntries(
      NAMES.filter(() => below(3) > 0).map((name) => [name, anyValue(depth)]),
    );
  const operatorOf = (depth: number): Condition => {
    const value = pick(VALUES);
    return pick<() => Condition>([
      () => ({ [pick(["$eq", "$ne", "$gt", "$lte"])]: value }),
      () => ({ [pick(["$in", "$nin", "$all"])]: [value, pick(VALUES)] }),
      () => ({ $exists: below(2) === 0 }),
      () => ({ $type: pick(["string", "number", "object", "array", "null"]) }),
      () => ({ $size: below(3) }),
      () => ({ $regex: "^a" }),
      () => ({ $not: operatorOf(0) }),
      () => ({
        $elemMatch: depth > 0 ? conditionOf(depth - 1) : operatorOf(0),
      }),
    ])();
  };
  const conditionOf = (depth: number): Condition => {
    if (depth > 0 && below(4) === 0) {
      const parts = [conditionOf(depth - 1), conditionOf(depth - 1)];
      return { [pick(["$and", "$or", "$nor"])]: parts };
    }
    const path = Array.from({ length: 1 + below(3) }, () => pick(NAMES));
    return { [path.join(".")]: operatorOf(depth) };
  };
  const objectsIn = (value: unknown): object[] => {
    if (value === null || typeof value !== "object") return [];
    const inside = Object.values(value).flatMap(objectsIn);
    return Array.isArray(value) ? inside : [value, ...inside];
  };

  let refusals = 0;
  for (let round = 0; round < 4000; round++) {
    const condition = conditionOf(2);
    const input = bodyOf(2);
    const before = holds(condition, input, "ignored");
    if (!before) refusals++;
    const original = JSON.stringify(input);
    Object.defineProperty(pick(objectsIn(input)), pick(HOSTILE), {
      value: pick(CLAIMS),
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const label = `${JSON.stringify(condition)} on ${original}, then ${JSON.stringify(input)}`;
    for (const body of [input, Object.assign({}, input)]) {
      assertEquals(holds(condition, body, "ignored"), before, label);
    }
  }
  assertEquals(refusals > 1000, true);
});

function shuffled(value: unknown, below: (count: number) => number): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => shuffled(item, below));
  const entries = Object.entries(value);
  for (let index = entries.length - 1; index > 0; index--) {
    const other = below(index + 1);
    [entries[index], entries[other]] = [entries[other], entries[index]];
  }
  return Object.fromEntries(
    entries.map(([name, inner]) => [name, shuffled(inner, below)]),
  );
}

test("input: the order of the keys never changes the answer", () => {
  let state = 11;
  const below = (count: number): number => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * count);
  };
  const pick = <T>(items: readonly T[]): T => items[below(items.length)];
  const NAMES = ["a", "b", "c", "_bsontype", "__proto__", "constructor", "$eq"];
  const drawn = (depth: number): unknown => {
    const kind = depth === 0 ? 0 : below(5);
    if (kind === 0) return pick(["x", "y", 0, 1, true, null]);
    if (kind === 1) {
      return Array.from({ length: below(3) }, () => drawn(depth - 1));
    }
    return Object.fromEntries(
      NAMES.filter(() => below(2) > 0).map((name) => [name, drawn(depth - 1)]),
    );
  };
  const valuesIn = (value: unknown): unknown[] =>
    value === null || typeof value !== "object"
      ? [value]
      : [value, ...Object.values(value).flatMap(valuesIn)];
  // The operand is a value of the body, its keys in another order.
  const operatorOf = (body: unknown, depth: number): Condition => {
    const value = shuffled(pick(valuesIn(body)), below);
    const inner = () => operatorOf(body, depth - 1);
    return pick<() => Condition>([
      () => ({ [pick(["$eq", "$ne"])]: value }),
      () => ({ [pick(["$gt", "$gte", "$lt", "$lte"])]: value }),
      () => ({ [pick(["$in", "$nin"])]: [1, value] }),
      () => (depth > 0 ? { $not: inner() } : { $eq: value }),
      () => (depth > 0 ? { $elemMatch: inner() } : { $ne: value }),
      () => ({ $all: [value] }),
    ])();
  };

  let [held, refused, reordered] = [0, 0, 0];
  for (let round = 0; round < 6000; round++) {
    const body = { a: drawn(3), b: drawn(3), c: drawn(2) };
    const path = pick(["a", "b", "c", "a.b", "b.a", "a.b.c"]);
    let condition: Condition = { [path]: operatorOf(body, 2) };
    if (below(3) === 0) condition = { $nor: [condition, { c: "z" }] };
    if (conditionProblem(condition) !== null) continue;
    const answer = (input: unknown): boolean | "refused" => {
      try {
        return holds(condition, input, "ignored");
      } catch {
        return "refused";
      }
    };
    const before = answer(body);
    if (before === true) held++;
    if (before === "refused") refused++;
    for (let turn = 0; turn < 3; turn++) {
      const input = shuffled(body, below);
      if (JSON.stringify(input) !== JSON.stringify(body)) reordered++;
      const label = `${JSON.stringify(condition)} on ${JSON.stringify(body)}, then ${JSON.stringify(input)}`;
      assertEquals(answer(input), before, label);
    }
  }
  assert(held > 1000 && refused < 3000 && reordered > 5000);
});

test("input: a denied value cannot be sent with its keys the other way round", async () => {
  const both = { a: 1, b: { c: [{ x: 1, y: 2 }], d: null } };
  const turned = { b: { d: null, c: [{ y: 2, x: 1 }] }, a: 1.0 };
  const cases = [
    [{ rate: { $ne: both } }, false],
    [{ rate: { $nin: [both] } }, false],
    [{ $nor: [{ rate: both }] }, false],
    [{ rate: { $not: { $gte: both } } }, false],
    [{ rate: both }, true],
  ] as const;
  for (const [condition, expected] of cases) {
    const ctx = contextWith([
      invitations.grant("create", { on: ON, input: condition }),
    ]);
    for (const rate of [both, turned, JSON.parse(JSON.stringify(turned))]) {
      const answer = await ctx.check("invitations.create", ...ON, {
        input: { rate },
      });
      assertEquals(answer.ok, expected, JSON.stringify(condition));
    }
  }
});

test("input: a large body is listed once, whatever it is compared with", () => {
  const wide = (count: number, shift = 0): Record<string, unknown> =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        `k${(index * 7919 + shift) % count}`,
        index,
      ]),
    );
  let listings = 0;
  const counted = (value: Record<string, unknown>) =>
    new Proxy(value, {
      ownKeys(target) {
        listings++;
        return Reflect.ownKeys(target);
      },
    });
  const operands = Array.from({ length: 300 }, (_, index) =>
    index % 2 === 0 ? { k: index } : { ...wide(50, index), k0: "other" },
  );
  const rate = counted(wide(50));
  const conditions: Condition[] = [
    { rate: { $in: operands } },
    { rate: { $nin: operands.slice(0, 10) } },
    { $nor: operands.map((operand) => ({ rate: operand })) },
    { $or: operands.map((operand) => ({ rate: { $gte: operand } })) },
    { rates: { $nin: operands } },
  ];
  for (const condition of conditions) {
    const input = { rate, rates: [rate, rate, rate] };
    holds(condition, input, "ignored");
    listings = 0;
    holds(condition, input, "ignored");
    assert(listings <= 1, `${listings} listings`);
  }
});

test("input: a key set to undefined is missing for every operator", () => {
  const conditions: [Condition, boolean][] = [
    [{ role: { $exists: true } }, false],
    [{ role: { $exists: false } }, true],
    [{ role: { $type: "null" } }, false],
    [{ role: { $eq: null } }, true],
    [{ "list.role": { $exists: true } }, false],
    [{ list: { $elemMatch: { role: { $exists: true } } } }, false],
    [{ list: { $elemMatch: { role: { $not: { $exists: true } } } } }, true],
  ];
  const input = { role: undefined, list: [{ role: undefined }] };
  for (const [condition, expected] of conditions) {
    const label = JSON.stringify(condition);
    assertEquals(holds(condition, input, "ignored"), expected, label);
    assertEquals(holds(condition, { list: [{}] }, "ignored"), expected, label);
  }
});

test("input: what a body may retype, and what stays another value", () => {
  const passes = (denied: unknown, sent: unknown): boolean =>
    holds({ rate: { $ne: denied } }, { rate: sent }, "ignored");
  for (const text of ["0", "-0", "0.0", "0e5"]) {
    assertEquals(passes({ a: 0 }, { a: JSON.parse(text) }), false, text);
  }
  assertEquals(passes({ a: 1 }, { a: 1, b: undefined }), false);
  assertEquals(passes({ a: 1 }, { a: 1, b: null }), true);
  assertEquals(passes({ a: [1, 2] }, { a: [2, 1] }), true);
  assertEquals(passes({ a: 1 }, { a: "1" }), true);
});

test("input: a grant is handed on whatever the order of its keys, a where is not", () => {
  const [one, other] = [{ rate: { x: 1, y: 2 } }, { rate: { y: 2, x: 1 } }];
  assertEquals(implies(one, other, "ignored"), true);
  assertEquals(implies(one, other), false);
  assertEquals(
    implies({ rate: { $ne: one.rate } }, { rate: { $ne: other.rate } }),
    false,
  );
  const { delegation } = createSystem({ permissions: [invitations] });
  assertEquals(
    delegation.covers(
      invitations.grant("create", { on: ON, input: one }),
      invitations.grant("create", { on: ON, input: other }),
    ),
    true,
  );
});

test("input: a condition MongoDB would refuse is read by the check", async () => {
  const cases = [
    [{ mail: { $regex: "^[\\w-\\.]+@" } }, { mail: "a.b-c@x.fr" }],
    [{ city: { $regex: "\\u00c9" } }, { city: "É" }],
    [{ code: { $regex: "(?<=a+)b" } }, { code: "aab" }],
    [{ role: { $in: "member" } }, { role: "member" }],
  ] as const;
  for (const [condition, held] of cases) {
    const ctx = contextWith([
      invitations.grant("create", { on: ON, input: condition }),
    ]);
    const check = async (input: unknown) =>
      (await ctx.check("invitations.create", ...ON, { input })).ok;
    assertEquals(await check(held), true);
    assertEquals(await check({}), false);
  }
});

test("input: a condition no check could read is refused with its grant", () => {
  const { explain, audit } = createSystem({ permissions: [invitations] });
  const malformed: Condition[] = [
    { rate: { $gt: 3, plain: 1 } },
    { $or: { role: "member" } },
    { mail: { $regex: "(" } },
    { mail: { $options: "i" } },
  ];
  for (const input of malformed) {
    const grant: Grant = { key: "invitations.create", on: [...ON], input };
    const label = JSON.stringify(input);
    assert(explain(grant) !== null, label);
    assertEquals(audit([grant]).length, 1, label);
  }
});

test("input: unconditional grant + input -> ok", async () => {
  const ctx = contextWith([invitations.grant("create", { on: ON })]);
  const result = await ctx.check("invitations.create", ...ON, {
    input: { flowId: "flow:abc" },
  });
  assertEquals(result.ok, true);
});

test("input: unconditional grant + no input -> ok", async () => {
  const ctx = contextWith([invitations.grant("create", { on: ON })]);
  const result = await ctx.check("invitations.create", ...ON);
  assertEquals(result.ok, true);
});

test("input: conditional grant + matching input -> ok", async () => {
  const ctx = contextWith([
    invitations.grant("create", { on: ON, input: { flowId: "flow:abc" } }),
  ]);
  const result = await ctx.check("invitations.create", ...ON, {
    input: { flowId: "flow:abc" },
  });
  assertEquals(result.ok, true);
});

test("input: conditional grant + mismatched input -> deny", async () => {
  const ctx = contextWith([
    invitations.grant("create", { on: ON, input: { flowId: "flow:abc" } }),
  ]);
  const result = await ctx.check("invitations.create", ...ON, {
    input: { flowId: "flow:zzz" },
  });
  assertEquals(result.ok, false);
});

test("input: conditional grant + no input -> deny (cannot validate)", async () => {
  const ctx = contextWith([
    invitations.grant("create", { on: ON, input: { flowId: "flow:abc" } }),
  ]);
  const result = await ctx.check("invitations.create", ...ON);
  assertEquals(result.ok, false);
});

test("input: mixed grants (unconditional + conditional) -> broadest wins with input", async () => {
  const ctx = contextWith([
    invitations.grant("create", { on: ON }),
    invitations.grant("create", { on: ON, input: { flowId: "flow:abc" } }),
  ]);
  const result = await ctx.check("invitations.create", ...ON, {
    input: { flowId: "flow:zzz" },
  });
  assertEquals(result.ok, true);
});

test("input: mixed grants -> broadest wins without input", async () => {
  const ctx = contextWith([
    invitations.grant("create", { on: ON }),
    invitations.grant("create", { on: ON, input: { flowId: "flow:abc" } }),
  ]);
  const result = await ctx.check("invitations.create", ...ON);
  assertEquals(result.ok, true);
});

test("input: multiple conditional grants -> any matching wins", async () => {
  const ctx = contextWith([
    invitations.grant("create", { on: ON, input: { flowId: "flow:abc" } }),
    invitations.grant("create", { on: ON, input: { flowId: "flow:def" } }),
  ]);
  const result = await ctx.check("invitations.create", ...ON, {
    input: { flowId: "flow:def" },
  });
  assertEquals(result.ok, true);
});

test("input: nested field in input matches a dotted-path condition", async () => {
  const ctx = contextWith([
    invitations.grant("create", {
      on: ON,
      input: { "params.expoOrganizationId": "expo_organization:o1" },
    }),
  ]);
  const result = await ctx.check("invitations.create", ...ON, {
    input: {
      flowId: "flow:abc",
      params: { expoOrganizationId: "expo_organization:o1" },
    },
  });
  assertEquals(result.ok, true);
});

test("input: empty input condition treated as unconditional", async () => {
  const ctx = contextWith([invitations.grant("create", { on: ON, input: {} })]);
  const result = await ctx.check("invitations.create", ...ON);
  assertEquals(result.ok, true);
});
