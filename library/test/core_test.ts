import { test } from "node:test";
import {
  ALL,
  action,
  createSystem,
  defineRule,
  entity,
  type Grant,
  type GrantRejection,
  permissions,
} from "../mod.ts";
import { assert, assertEquals, assertThrows } from "./+assert.ts";
import { createFixture } from "./+fixture.ts";

function setup(grants: (fixture: ReturnType<typeof createFixture>) => Grant[]) {
  const fixture = createFixture();
  const rejections: GrantRejection[] = [];
  const held = grants(fixture);
  const system = createSystem({
    permissions: fixture.all,
    providers: [
      { name: "test", cacheKey: (subject) => subject.id, fetch: () => held },
    ],
    hooks: { onGrantRejected: (event) => rejections.push(event) },
  });
  const ctx = system.context({ subject: { id: "user:9" } });
  return { fixture, system, ctx, rejections };
}

test("check: a grant on one user reads that user and no other", async () => {
  const { ctx } = setup(({ sets }) => [
    sets.users.grant("read", { id: "g", on: "user:1" }),
  ]);
  const own = await ctx.check("users.read", "user:1");
  assert(own.ok);
  assertEquals(own.doc?.email, "a@x.fr");
  assertEquals(own.grants, ["g"]);
  assertEquals((await ctx.check("users.read", "user:2")).ok, false);
});

test("check: refuses a wildcard instead of answering a capability", async () => {
  const { ctx } = setup(({ sets }) => [sets.users.grant("read", { on: ALL })]);
  const result = await ctx.check("users.read", "user:*");
  assertEquals(result.ok, false);
  assertEquals(await ctx.could("users.read"), true);
});

test("could: pads the missing segments with wildcards", async () => {
  const { ctx } = setup(({ sets }) => [
    sets.participants.grant("read", { on: ["exposition:1", ALL] }),
  ]);
  assertEquals(await ctx.could("expositions.participants.read"), true);
  assertEquals(
    await ctx.could("expositions.participants.read", "exposition:1"),
    true,
  );
  assertEquals(
    await ctx.could("expositions.participants.read", "exposition:2"),
    false,
  );
});

test("scope: a list grant on one user restricts the rows to that user", async () => {
  const { ctx, fixture } = setup(({ sets }) => [
    sets.users.grant("list", { on: "user:1" }),
  ]);
  const scope = await ctx.scope("users.list");
  assert(scope.ok);
  assertEquals(scope.query.filter, { _id: "user:1" });
  assertEquals(scope.query.stages, null);
  const everyone = [...fixture.stores.users.values()];
  const visible = await scope.projectAll(everyone);
  assertEquals(
    visible.map((doc) => doc._id),
    ["user:1"],
  );
});

test("scope: an unrestricted grant says so explicitly", async () => {
  const { ctx } = setup(({ sets }) => [sets.users.grant("list", { on: ALL })]);
  const scope = await ctx.scope("users.list");
  assert(scope.ok);
  assertEquals(scope.query.filter, {});
  assertEquals(scope.query.stages, null);
});

test("scope: row filters of several grants are alternatives", async () => {
  const { ctx } = setup(({ sets }) => [
    sets.users.grant("list", { on: ALL, where: { tenant: "t1" } }),
    sets.users.grant("list", { on: "user:2" }),
  ]);
  const scope = await ctx.scope("users.list");
  assert(scope.ok);
  assertEquals(scope.query.filter, {
    $or: [{ tenant: "t1" }, { _id: "user:2" }],
  });
  assertEquals(scope.query.stages, null);
});

test("scope: a denied row is dropped, or replaced only on request", async () => {
  const { ctx, fixture } = setup(({ sets }) => [
    sets.users.grant("list", { on: ALL, where: { tenant: "t1" } }),
  ]);
  const scope = await ctx.scope("users.list");
  assert(scope.ok);
  const outsider = fixture.stores.users.get("user:2");
  assert(outsider);
  assertEquals(await scope.project(outsider), null);
  assertEquals(
    await scope.project(outsider, { denied: (doc) => ({ _id: doc._id }) }),
    { _id: "user:2" },
  );
});

test("scope: each row gets the fields of the grants that cover it", async () => {
  const { ctx, fixture } = setup(({ sets }) => [
    sets.users.grant("list", { on: ALL, where: { tenant: "t1" } }),
    sets.users.grant("list", {
      on: ALL,
      where: { tenant: "t2" },
      fields: { _id: true, firstname: true },
    }),
  ]);
  const scope = await ctx.scope("users.list");
  assert(scope.ok);
  const rows = await scope.projectAll([...fixture.stores.users.values()]);
  assertEquals(rows[0].notes, "vip");
  assertEquals(rows[1], { _id: "user:2", firstname: "Bob" });
});

test("scope: projecting a page reads nothing more from the store", async () => {
  const { ctx, fixture } = setup(({ sets }) => [
    sets.users.grant("list", { on: ALL }),
  ]);
  const scope = await ctx.scope("users.list");
  assert(scope.ok);
  fixture.loads.length = 0;
  await scope.projectAll([...fixture.stores.users.values()]);
  assertEquals(fixture.loads, []);
});

test("grant: a misspelled constraint is rejected, never ignored", async () => {
  const { ctx, rejections } = setup(() => [
    {
      id: "typo",
      key: "users.list",
      on: ["user:*"],
      parents: { usr: { tenant: "t1" } },
    },
  ]);
  assertEquals((await ctx.scope("users.list")).ok, false);
  assertEquals((await ctx.check("users.read", "user:2")).ok, false);
  assertEquals(rejections.length, 1);
  assertEquals(rejections[0].provider, "test");
  assertEquals(
    rejections[0].reason,
    'constraint "usr" is read by no rule of this key',
  );
});

test("grant: an undeclared condition is rejected", async () => {
  const { ctx, rejections } = setup(() => [
    { key: "users.update", on: ["user:*"], when: ["selfOny"] },
  ]);
  assertEquals((await ctx.check("users.update", "user:2")).ok, false);
  assertEquals(
    rejections[0].reason,
    'condition "selfOny" is declared by no rule of this key',
  );
});

test("grant: a target of the wrong entity is rejected", async () => {
  const { ctx, rejections } = setup(() => [
    { key: "users.read", on: ["exposition:1"] },
    { key: "users.read", on: ["user:1", "user:2"] },
    { key: "users.read" },
    { key: "users.raed", on: ["user:1"] },
  ]);
  assertEquals(await ctx.could("users.read"), false);
  assertEquals(
    rejections.map((event) => event.reason),
    [
      'target segment 0 is not a "user" reference',
      "target has 2 segments, the key takes 1",
      "target is missing",
      'unknown permission key "users.raed"',
    ],
  );
});

test("grant: restrictions a key cannot honour are rejected", async () => {
  const { rejections, ctx } = setup(() => [
    { key: "users.delete", on: ["user:*"], fields: { email: true } },
    { key: "users.delete", on: ["user:*"], input: { role: "x" } },
    { key: "users.read", on: ["user:*"], where: { $where: "1" } },
  ]);
  assertEquals(await ctx.could("users.delete"), false);
  assertEquals(await ctx.could("users.read"), false);
  assertEquals(rejections.length, 3);
});

test("grant: unknown top-level tags travel with the grant", async () => {
  const { ctx, system } = setup(({ sets }) => [
    sets.users.grant("read", {
      on: ALL,
      extra: { requiresCapability: "CAP.X" },
    }),
  ]);
  assertEquals(await ctx.could("users.read"), true);
  const [held] = await ctx.heldGrants();
  assertEquals(
    (held as Grant & { requiresCapability?: string }).requiresCapability,
    "CAP.X",
  );
  assertEquals(system.explain(held), null);
});

test("update: the body is reduced to the granted fields", async () => {
  const { ctx } = setup(({ sets }) => [
    sets.users.grant("update", {
      on: "user:1",
      fields: { firstname: true, lastname: true },
    }),
  ]);
  const result = await ctx.check("users.update", "user:1", {
    input: { firstname: "Zoe", email: "evil@x.fr" },
  });
  assert(result.ok);
  assertEquals(result.input, { firstname: "Zoe" });
});

test("create: the input constraint of the grant is enforced", async () => {
  const { ctx } = setup(({ sets }) => [
    sets.expositions.grant("create", {
      input: { entrepriseId: "entreprise:e1" },
    }),
  ]);
  assertEquals(
    (
      await ctx.check("expositions.create", {
        input: { entrepriseId: "entreprise:e1" },
      })
    ).ok,
    true,
  );
  assertEquals(
    (
      await ctx.check("expositions.create", {
        input: { entrepriseId: "entreprise:e2" },
      })
    ).ok,
    false,
  );
  assertEquals((await ctx.check("expositions.create")).ok, false);
});

test("conditions: self, owner, member and custom restrict a wide grant", async () => {
  const fixture = createFixture();
  const system = createSystem({
    permissions: fixture.all,
    providers: [
      () => [
        fixture.sets.users.grant("update", { on: ALL, when: ["self"] }),
        fixture.sets.notes.grant("update", { on: ALL, when: ["author"] }),
        fixture.sets.notes.grant("read", {
          on: ALL,
          when: ["reader", "short"],
        }),
      ],
    ],
  });
  const ada = system.context({ subject: { id: "user:1" } });
  const bob = system.context({ subject: { id: "user:2" } });
  assertEquals((await ada.check("users.update", "user:1")).ok, true);
  assertEquals((await ada.check("users.update", "user:2")).ok, false);
  assertEquals((await ada.check("notes.update", "note:n1")).ok, true);
  assertEquals((await bob.check("notes.update", "note:n1")).ok, false);
  assertEquals((await bob.check("notes.read", "note:n1")).ok, true);
  assertEquals((await ada.check("notes.read", "note:n1")).ok, false);
});

test("children: a document under another parent is not found", async () => {
  const { ctx } = setup(({ sets }) => [
    sets.devices.grant("approve", { on: ALL }),
    sets.participants.grant("read", { on: ALL, where: { status: "pending" } }),
  ]);
  assertEquals(
    (
      await ctx.check(
        "expositions.security.devices.approve",
        "exposition:1",
        "device:d1",
      )
    ).ok,
    true,
  );
  assertEquals(
    (
      await ctx.check(
        "expositions.security.devices.approve",
        "exposition:2",
        "device:d1",
      )
    ).ok,
    false,
  );
  assertEquals(
    (
      await ctx.check(
        "expositions.participants.read",
        "exposition:2",
        "participant:p3",
      )
    ).ok,
    true,
  );
  assertEquals(
    (
      await ctx.check(
        "expositions.participants.read",
        "exposition:1",
        "participant:p3",
      )
    ).ok,
    false,
  );
});

test("relations: a joined constraint filters lists and single reads alike", async () => {
  const { ctx, fixture } = setup(({ sets }) => [
    sets.participants.grant("list", {
      on: ["exposition:1", ALL],
      related: {
        memberships: {
          organizationId: "expo_organization:o1",
          status: "active",
        },
      },
      fields: { _id: true, email: true },
    }),
  ]);
  const scope = await ctx.scope(
    "expositions.participants.list",
    "exposition:1",
  );
  assert(scope.ok);
  assertEquals(scope.query.filter, {});
  assert(scope.query.stages);
  assertEquals(scope.query.stages.length, 2);
  const page = [...fixture.stores.participants.values()].filter(
    (doc) => doc.expositionId === "exposition:1",
  );
  assertEquals(await scope.projectAll(page), [
    { _id: "participant:p1", email: "p1@x.fr" },
  ]);
  assertEquals(
    (
      await ctx.check(
        "expositions.participants.read",
        "exposition:1",
        "participant:p2",
      )
    ).ok,
    false,
  );
});

test("parents: a grant may constrain the parent document", async () => {
  const { ctx } = setup(({ sets }) => [
    sets.participants.grant("read", {
      on: ALL,
      parents: { exposition: { entrepriseId: "entreprise:e1" } },
    }),
  ]);
  assertEquals(
    (
      await ctx.check(
        "expositions.participants.read",
        "exposition:1",
        "participant:p1",
      )
    ).ok,
    true,
  );
  assertEquals(
    (
      await ctx.check(
        "expositions.participants.read",
        "exposition:2",
        "participant:p3",
      )
    ).ok,
    false,
  );
});

test("ask: an untyped question from the outside never throws", async () => {
  const { ctx } = setup(({ sets }) => [sets.users.grant("read", { on: ALL })]);
  assertEquals(await ctx.ask("users.read", "user:1"), true);
  assertEquals(await ctx.ask("users.nope", ["user:1"]), false);
  assertEquals(await ctx.ask("users.read", ["a", "b"]), false);
});

test("ask: a wildcard in an id from the outside is never a yes", async () => {
  const { ctx } = setup(({ sets }) => [sets.users.grant("read", { on: ALL })]);
  for (const id of ["user:*", "user:1*", "*"]) {
    assertEquals(await ctx.ask("users.read", id), false, id);
    assertEquals((await ctx.check("users.read", id)).ok, false, id);
  }
});

test("could and reach: a document is never named under a parent left open", async () => {
  const { ctx } = setup(({ sets }) => [
    sets.participants.grant("read", { on: ALL }),
  ]);
  const key = "expositions.participants.read";
  for (const parent of ["exposition:*", "*"]) {
    assertEquals(await ctx.could(key, parent, "participant:none"), false);
    assertEquals(await ctx.reach(key, parent, "participant:none"), "none");
  }
  assertEquals(await ctx.could(key, "exposition:*", "participant:*"), true);
  assertEquals(await ctx.reach(key, "exposition:*"), "all");
  assertEquals(await ctx.reach(key, "exposition:1", "participant:*"), "all");
  assertEquals(await ctx.could(key, "exposition:1", "participant:p1"), true);
});

test("forbid: naming another parent does not lift the interdiction", async () => {
  const folder = entity("folder", {});
  const request = folder.child("request", {
    load: (folderId, id) =>
      folderId === "folder:1" && id === "request:1"
        ? { _id: id, authorId: "user:1" }
        : null,
    conditions: { author: { owner: "authorId" } },
  });
  const requests = permissions(request, "requests", {
    approve: action({ forbid: ["author"] }),
  });
  const system = createSystem({
    permissions: [requests],
    providers: [() => [requests.grant("approve", { on: ALL })]],
  });
  const check = async (id: string, ...path: [string, string]) =>
    (
      await system
        .context({ subject: { id } })
        .check("requests.approve", ...path)
    ).ok;
  assertEquals(await check("user:2", "folder:1", "request:1"), true);
  assertEquals(await check("user:1", "folder:1", "request:1"), false);
  assertEquals(await check("user:1", "folder:2", "request:1"), false);
});

test("a target longer than the key takes is refused, not cut short", async () => {
  const { ctx } = setup(({ sets }) => [
    sets.expositions.grant("read", { on: "exposition:1" }),
    sets.platform.grant("analytics.read", {}),
  ]);
  const untyped = ctx as unknown as {
    check(...args: unknown[]): Promise<{ ok: boolean }>;
    could(...args: unknown[]): Promise<boolean>;
    reach(...args: unknown[]): Promise<string>;
  };
  const on = ["expositions.read", "exposition:1"] as const;
  assertEquals((await untyped.check(...on, undefined)).ok, true);
  assertEquals((await untyped.check(...on, { at: new Date() })).ok, true);
  assertEquals(await untyped.could(...on, undefined), true);

  assertEquals((await untyped.check(...on, "participant:p1")).ok, false);
  assertEquals((await untyped.check(...on, {}, "participant:p1")).ok, false);
  assertEquals(await untyped.could(...on, "participant:p1"), false);
  assertEquals(await untyped.reach(...on, "participant:p1"), "none");
  assertEquals(await untyped.could("expositions.read", null), false);
  assertEquals(await untyped.could("expositions.read"), true);
  assertEquals(await untyped.could("expositions.read", undefined), false);
  assertEquals(await untyped.reach("expositions.read", undefined), "none");
  assertEquals(
    (await untyped.check("platform.analytics.read", "exposition:1")).ok,
    false,
  );
});

test("a context keeps the subject it was bound with", async () => {
  const { system, ctx } = setup(({ sets }) => [
    sets.notes.grant("read", { on: ALL, when: ["author"] }),
  ]);
  const smuggled = {
    at: new Date(),
    subject: { id: "user:1" },
    ids: ["note:n1"],
  };
  const answer = await ctx.check("notes.read", "note:n1", smuggled);
  assertEquals(answer.ok, false);
  const spread = system.context({ ...smuggled, subject: { id: "user:9" } });
  assertEquals((await spread.check("notes.read", "note:n2")).ok, false);
});

test("a subject without an id has no context: it would own what nobody owns", () => {
  const { system } = setup(() => []);
  for (const subject of [undefined, null, {}, { id: undefined }, { id: 1 }]) {
    assertThrows(
      () => system.context({ subject: subject as never }),
      Error,
      "the subject needs a string id",
    );
  }
});

test("entity: two things a grant restricts cannot share a name", () => {
  const load = () => ({ _id: "x" });
  const rows = {
    localField: "_id",
    foreignField: "folderId",
    load: () => [],
  };
  const folder = entity("folder", { load });
  const refused = (declare: () => unknown) =>
    assertThrows(declare, Error, "names two things a grant can restrict");
  refused(() => folder.child("folder", { load }));
  refused(() =>
    folder.child("file", {
      load,
      relations: { box: { ...rows, id: "folder" } },
    }),
  );
  refused(() =>
    entity("file", { load, relations: { me: { ...rows, id: "file" } } }),
  );
  refused(() =>
    entity("file", {
      load,
      relations: { a: { ...rows, id: "links" }, b: { ...rows, id: "links" } },
    }),
  );
  entity("folder", {}).child("folder", { load });
});

test("grant: a restriction named __proto__ is refused like any unknown name", () => {
  const { system } = setup(() => []);
  for (const slot of ["parents", "related"]) {
    const stored = JSON.parse(
      `{"key":"expositions.participants.read","on":["exposition:1","participant:*"],"${slot}":{"__proto__":{"status":"active"}}}`,
    );
    assert(system.explain(stored)?.includes('"__proto__"'));
  }
});

test("an answer given as a promise is refused, never read as a yes", async () => {
  const item = entity("item", {
    load: (id) => ({ _id: id }),
    conditions: { ready: { test: (async () => false) as never } },
  });
  const rows = (returned: unknown) =>
    defineRule({
      name: "mine",
      when: String(returned),
      perDocument: true,
      check: () => true,
      rows: () => returned as never,
    });
  const promised = rows(Promise.resolve({ ownerId: "user:1" }));
  const refusal = rows(false);
  const items = permissions(item, "items", {
    read: action({ rules: [promised, refusal] }),
  });
  const contextWith = (name: string) =>
    createSystem({
      permissions: [items],
      providers: [() => [{ key: "items.read", on: ["item:*"], when: [name] }]],
    }).context({ subject: { id: "user:1" } });
  assertEquals(await contextWith("ready").ask("items.read", "item:1"), false);
  for (const rule of [promised, refusal]) {
    const scope = await contextWith(String(rule.when)).scope("items.read");
    assertEquals(scope.ok, false);
  }
});

test("a condition that answers later is refused, as a when and as a forbid", async () => {
  const later = (value: unknown) => ({
    // biome-ignore lint/suspicious/noThenProperty: a query builder is a thenable
    then: (resolve: (value: unknown) => void) => resolve(value),
  });
  const late = {
    asyncOwner: { owner: async () => "user:1" },
    asyncMember: { member: async () => ["user:1"] },
    asyncTest: { test: async () => true },
    failing: { owner: () => Promise.reject(new Error("closed")) },
    lazyOwner: { owner: () => later("user:1") },
    lazyMember: { member: () => later(["user:1"]) },
    lazyTest: { test: () => later(false) },
    idAsList: { member: () => "user:12" },
  };
  for (const [name, condition] of Object.entries(late)) {
    const item = entity("item", {
      load: (id) => ({ _id: id }),
      conditions: { late: condition as never },
    });
    const items = permissions(item, "items", {
      read: action(),
      remove: action({ forbid: ["late"] }),
      wrapped: action({
        rules: [
          { name: "wrapped", check: () => ({ ok: later(false) }) as never },
        ],
      }),
    });
    const ctx = createSystem({
      permissions: [items],
      providers: [
        () => [
          { key: "items.read", on: ["item:*"], when: ["late"] },
          { key: "items.remove", on: ["item:*"] },
          { key: "items.wrapped", on: ["item:*"] },
        ],
      ],
    }).context({ subject: { id: "user:1" } });
    assertEquals((await ctx.check("items.read", "item:1")).ok, false, name);
    assertEquals((await ctx.check("items.remove", "item:1")).ok, false, name);
    assertEquals((await ctx.check("items.wrapped", "item:1")).ok, false, name);
  }
});

test("grant: a condition on an undefined value is refused, it would match what has none", async () => {
  const organisationId: string | undefined = undefined;
  const { system, ctx, rejections } = setup(() => [
    { key: "users.list", on: ["user:*"], where: { organisationId } },
  ]);
  const problem = system.explain({
    key: "users.list",
    on: ["user:*"],
    where: { $or: [{ tenant: { $in: ["t1", organisationId] } }] },
  });
  assert(problem?.startsWith("Undefined value at $.$or[0].tenant.$in[1]"));
  assertEquals((await ctx.check("users.read", "user:1")).ok, false);
  assertEquals((await ctx.scope("users.list")).ok, false);
  assertEquals(rejections.length, 1);
  assertEquals(
    system.explain({ key: "users.list", on: ["user:*"], where: undefined }),
    null,
  );
});
