import { test } from "node:test";
import { type Condition, holds } from "../condition.ts";
import {
  action,
  createSystem,
  entity,
  type Grant,
  permissions,
} from "../mod.ts";
import { assertEquals } from "./+assert.ts";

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
    const before = holds(condition, input);
    if (!before) refusals++;
    const original = JSON.stringify(input);
    Object.defineProperty(pick(objectsIn(input)), pick(HOSTILE), {
      value: pick(CLAIMS),
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const label = `${JSON.stringify(condition)} on ${original}, then ${JSON.stringify(input)}`;
    assertEquals(holds(condition, input), before, label);
    assertEquals(holds(condition, Object.assign({}, input)), before, label);
  }
  assertEquals(refusals > 1000, true);
});

test("input and parents: a condition MongoDB would refuse is read by the check", async () => {
  const cases = [
    [{ mail: { $regex: "^[\\w-\\.]+@" } }, { mail: "a.b-c@x.fr" }],
    [{ city: { $regex: "\\u00c9" } }, { city: "É" }],
    [{ code: { $regex: "(?<=a+)b" } }, { code: "aab" }],
    [{ role: { $in: "member" } }, { role: "member" }],
  ] as const;
  const room = entity("room", { load: () => cases[current][1] });
  const desk = room.child("desk", { load: (_room, id) => ({ _id: id }) });
  const desks = permissions(desk, "desks", { read: action() });
  let current = 0;
  for (const [index, [condition, held]] of cases.entries()) {
    current = index;
    const ctx = contextWith([
      invitations.grant("create", { on: ON, input: condition }),
    ]);
    const check = async (input: unknown) =>
      (await ctx.check("invitations.create", ...ON, { input })).ok;
    assertEquals(await check(held), true);
    assertEquals(await check({}), false);
    const under = createSystem({
      permissions: [desks],
      providers: [
        () => [
          desks.grant("read", {
            on: ["room:1", "desk:1"],
            parents: { room: condition },
          }),
        ],
      ],
    }).context({ subject: { id: "user:1" } });
    assertEquals(
      (await under.check("desks.read", "room:1", "desk:1")).ok,
      true,
    );
    assertEquals((await under.scope("desks.read", "room:1")).ok, true);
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
