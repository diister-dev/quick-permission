import { test } from "node:test";
import {
  ALL,
  action,
  bundle,
  type Condition,
  createSystem,
  defineRule,
  entity,
  external,
  type Grant,
  list,
  memory,
  permissions,
  type RefConvention,
  type RuleContext,
  typedRefs,
} from "../mod.ts";
import { assert, assertEquals, assertRejects } from "./+assert.ts";
import { filterOf } from "./+query.ts";

type Workspace = { _id: string; archived: boolean };
type Page = {
  _id: string;
  workspaceId: string;
  status: string;
  title: string;
  secret: string;
};

const W1 = "workspace:w1";
const workspaceRows: Workspace[] = [{ _id: W1, archived: false }];
const pageRows: Page[] = [
  page("page:a1", W1, "draft"),
  page("page:a2", W1, "published"),
  page("page:b1", W1, "published"),
  page("page:other", "workspace:w2", "published"),
];

function page(_id: string, workspaceId: string, status: string): Page {
  return { _id, workspaceId, status, title: `Title of ${_id}`, secret: "s3" };
}

const workspace = entity("workspace", {
  load: (id) => workspaceRows.find((row) => row._id === id),
});
const pageEntity = workspace.child("page", {
  load: (workspaceId, id) =>
    pageRows.find((row) => row._id === id && row.workspaceId === workspaceId),
});
const pages = permissions(pageEntity, "pages", {
  create: action({ on: "parent" }),
  read: action({ fields: "doc" }),
  update: action({ fields: "input" }),
  list: list("read"),
});

function contextWith(...grants: Grant[]) {
  return createSystem({
    permissions: [pages],
    providers: [() => grants],
    storage: memory(),
  }).context({ subject: { id: "account:ada" } });
}

test("check: a condition is refused on a document that does not exist", async () => {
  const notDraft = contextWith(
    pages.grant("update", {
      on: [W1, ALL],
      where: { status: { $ne: "draft" } },
    }),
  );
  assertEquals((await notDraft.check("pages.update", W1, "page:a2")).ok, true);
  assertEquals(
    (await notDraft.check("pages.update", W1, "page:none")).ok,
    false,
  );
  assertEquals(
    (await notDraft.check("pages.update", W1, "page:other")).ok,
    false,
  );
});

test("check: a condition is refused on a parent that does not exist", async () => {
  const active = contextWith(
    pages.grant("create", {
      on: ALL,
      parents: { workspace: { archived: { $ne: true } } },
    }),
  );
  assertEquals((await active.check("pages.create", W1)).ok, true);
  assertEquals(
    (await active.check("pages.create", "workspace:none")).ok,
    false,
  );
});

test("scope: a grant on a part of the ids lists only these rows", async () => {
  const some = contextWith(pages.grant("list", { on: [W1, "page:a*"] }));
  const scope = await some.scope("pages.list", W1);
  assert(scope.ok);
  assertEquals(
    pageRows.filter((row) => scope.query(row)).map((row) => row._id),
    ["page:a1", "page:a2"],
  );
  assertEquals(await some.reach("pages.list", W1), "some");
  assertEquals((await some.check("pages.read", W1, "page:b1")).ok, false);
});

test("scope: a partial target the convention cannot express is refused", async () => {
  const { prefixOf: _prefixOf, ...withoutPrefix } = typedRefs;
  const refs: RefConvention = withoutPrefix;
  const note = entity("note", { refs, load: (id) => ({ _id: id }) });
  const notes = permissions(note, "notes", { list: action() });
  const ctx = createSystem({
    permissions: [notes],
    providers: [() => [notes.grant("list", { on: "note:a*" })]],
  }).context({ subject: { id: "account:ada" } });
  assertEquals((await ctx.scope("notes.list")).ok, false);
  assertEquals(await ctx.reach("notes.list"), "some");
  assertEquals((await ctx.check("notes.list", "note:a1")).ok, true);
});

test("scope: a grant no list can filter is dropped and reported, the others stay", async () => {
  const { prefixOf: _prefixOf, ...withoutPrefix } = typedRefs;
  const refs: RefConvention = withoutPrefix;
  const note = entity("note", { refs, load: (id) => ({ _id: id }) });
  const notes = permissions(note, "notes", { list: action() });
  const partial = notes.grant("list", { id: "partial", on: "note:a*" });
  const rejected: (string | undefined)[] = [];
  const contextOf = (...others: Grant[]) =>
    createSystem({
      permissions: [notes],
      providers: [() => [partial, ...others]],
      hooks: { onGrantRejected: ({ grant }) => rejected.push(grant.id) },
    }).context({ subject: { id: "account:ada" } });

  const all = contextOf(notes.grant("list", { id: "all", on: ALL }));
  const every = await all.scope("notes.list");
  assert(every.ok);
  assertEquals(every.query, { filter: {} });
  assertEquals(every.grants, ["all"]);
  assertEquals(await all.reach("notes.list"), "all");
  assertEquals(rejected, ["partial"]);

  const pinned = contextOf(notes.grant("list", { id: "one", on: "note:b" }));
  const one = await pinned.scope("notes.list");
  assert(one.ok);
  assertEquals(filterOf(one.query), { _id: "note:b" });
  assertEquals(await pinned.reach("notes.list"), "some");
});

test("scope: what only a document decides is refused, never listed", async () => {
  type Note = { _id: string; hidden: boolean };
  const rows: Note[] = [
    { _id: "note:1", hidden: false },
    { _id: "note:2", hidden: true },
  ];
  const note = entity("note", {
    load: (id) => rows.find((row) => row._id === id),
    conditions: {
      visible: { test: (doc) => !doc.hidden, whenUnknown: "allow" },
      hidden: { test: (doc) => doc.hidden },
    },
  });
  const notes = permissions(note, "notes", {
    read: action(),
    remove: action({ forbid: ["hidden"] }),
  });
  const ctx = createSystem({
    permissions: [notes],
    providers: [
      () => [
        notes.grant("read", { on: ALL, when: ["visible"] }),
        notes.grant("remove", { on: ALL }),
      ],
    ],
  }).context({ subject: { id: "account:ada" } });
  for (const [key, name] of [
    ["notes.read", "visible"],
    ["notes.remove", "hidden"],
  ] as const) {
    assertEquals((await ctx.check(key, "note:1")).ok, true);
    assertEquals((await ctx.check(key, "note:2")).ok, false);
    assertEquals(await ctx.reach(key), "some");
    assertEquals(await ctx.scope(key), {
      ok: false,
      reasons: [
        `condition "${name}" of "${key}" decides per document and declares no rows`,
      ],
    });
  }
});

test("scope: forbidding an owner or a member hides exactly the rows a check refuses", async () => {
  type Note = { _id: string; person?: unknown };
  const rows: Note[] = [
    { _id: "note:one", person: "account:ada" },
    { _id: "note:list", person: ["account:bob", "account:ada"] },
    { _id: "note:other", person: ["account:bob"] },
    { _id: "note:none" },
  ];
  const note = entity("note", {
    load: (id): Note | undefined => rows.find((row) => row._id === id),
    conditions: { owned: { owner: "person" }, shared: { member: "person" } },
  });
  const expected = {
    owned: ["note:list", "note:other", "note:none"],
    shared: ["note:one", "note:other", "note:none"],
  };
  for (const name of ["owned", "shared"] as const) {
    const notes = permissions(note, "notes", {
      remove: action({ forbid: [name] }),
    });
    const ctx = createSystem({
      permissions: [notes],
      providers: [() => [notes.grant("remove", { on: ALL })]],
      storage: memory(),
    }).context({ subject: { id: "account:ada" } });
    const checked: string[] = [];
    for (const { _id } of rows) {
      if ((await ctx.check("notes.remove", _id)).ok) checked.push(_id);
    }
    assertEquals(checked, expected[name]);
    const scope = await ctx.scope("notes.remove");
    assert(scope.ok);
    assertEquals(
      rows.filter((row) => scope.query(row)).map((row) => row._id),
      checked,
    );
  }
});

test("scope: rows that are no condition cost their grant, not the list", async () => {
  const malformed = [
    () => ({ org: undefined }),
    () => ({ $where: "true" }),
    () => new Map([["org", "acme"]]),
    () => new Date(0),
    () => [],
    async () => ({ org: "acme" }),
  ];
  for (const rows of malformed) {
    const note = entity("note", { load: (id) => ({ _id: id }) });
    const notes = permissions(note, "notes", {
      list: action({
        rules: [
          defineRule({
            name: "own",
            when: "own",
            perDocument: true,
            check: () => true,
            rows: rows as never,
          }),
        ],
      }),
    });
    const ruled = { key: "notes.list", on: ["note:*"], when: ["own"] };
    const contextOf = (...grants: Grant[]) =>
      createSystem({
        permissions: [notes],
        providers: [() => grants],
      }).context({ subject: { id: "account:ada" } });
    assertEquals((await contextOf(ruled).scope("notes.list")).ok, false);
    const beside = await contextOf(ruled, {
      key: "notes.list",
      on: ["note:b"],
    }).scope("notes.list");
    assert(beside.ok);
    assertEquals(filterOf(beside.query), { _id: "note:b" });
  }
});

test("grant: a Map or a Date is not an empty condition", async () => {
  const map = new Map([["status", "draft"]]);
  const odd = [
    { where: map },
    { where: new Date(0) },
    { parents: new Map([["workspace", { archived: false }]]) },
    { parents: { workspace: map } },
  ];
  for (const restriction of odd) {
    const grant = { key: "pages.list", on: [W1, "page:*"], ...restriction };
    const ctx = contextWith(grant as unknown as Grant);
    assertEquals((await ctx.check("pages.list", W1, "page:a1")).ok, false);
  }
});

test("reach: a grant on one parent does not reach every parent", async () => {
  const pinned = [
    pages.grant("read", { on: [W1, ALL] }),
    pages.grant("create", { on: W1 }),
  ];
  const one = contextWith(...pinned);
  assertEquals(await one.reach("pages.read"), "some");
  assertEquals(await one.reach("pages.read", W1), "all");
  assertEquals(await one.reach("pages.create"), "some");
  assertEquals(await one.reach("pages.create", W1), "all");

  const every = contextWith(
    ...pinned,
    pages.grant("read", { on: ALL }),
    pages.grant("create", { on: ALL }),
  );
  assertEquals(await every.reach("pages.read"), "all");
  assertEquals(await every.reach("pages.create"), "all");
});

test("reach: a grant that covers every row is enough, whatever stands beside it", async () => {
  const note = entity("note", {
    load: (id) => ({ _id: id }),
    conditions: { sure: { test: () => false, whenUnknown: "allow" } },
  });
  const own = defineRule({
    name: "own",
    when: "own",
    perDocument: true,
    check: () => false,
  });
  const notes = permissions(note, "notes", {
    read: action({ rules: [own] }),
  });
  const every = notes.grant("read", { on: ALL });
  const doubtful: Grant[] = [
    notes.grant("read", { on: ALL, when: ["sure"] }),
    { key: "notes.read", on: ["note:*"], when: ["own"] },
  ];
  for (const doubt of doubtful) {
    const contextOf = (...grants: Grant[]) =>
      createSystem({
        permissions: [notes],
        providers: [() => grants],
      }).context({ subject: { id: "account:ada" } });
    const alone = contextOf(doubt);
    assertEquals(await alone.reach("notes.read"), "some");
    assertEquals((await alone.scope("notes.read")).ok, false);

    const beside = contextOf(doubt, every);
    assertEquals(await beside.reach("notes.read"), "all");
    const scope = await beside.scope("notes.read");
    assert(scope.ok);
    assertEquals(filterOf(scope.query), {});
  }

  const parent = contextWith(
    pages.grant("read", {
      on: ALL,
      parents: { workspace: { archived: true } },
    }),
    pages.grant("read", { on: ALL }),
  );
  assertEquals(await parent.reach("pages.read"), "all");
});

test("condition: an owner or a member under a dotted name is read alike by a check and a list", async () => {
  type Memo = {
    readonly _id: string;
    readonly meta?: { readonly by?: string; readonly team?: readonly string[] };
    readonly "meta.by": string;
    readonly "meta.team": readonly string[];
  };
  const rows = [
    { _id: "memo:mine", meta: { by: "account:ada", team: ["account:ada"] } },
    { _id: "memo:other", meta: { by: "account:bob", team: ["account:bob"] } },
    { _id: "memo:none" },
  ] as unknown as readonly Memo[];
  const memo = entity("memo", {
    load: (id): Memo | undefined => rows.find((row) => row._id === id),
    conditions: {
      owned: { owner: "meta.by" },
      shared: { member: "meta.team" },
    },
  });
  for (const name of ["owned", "shared"] as const) {
    const memos = permissions(memo, "memos", {
      read: action(),
      remove: action({ forbid: [name] }),
    });
    const ctx = createSystem({
      permissions: [memos],
      providers: [
        () => [
          memos.grant("read", { on: ALL, when: [name] }),
          memos.grant("remove", { on: ALL }),
        ],
      ],
    }).context({ subject: { id: "account:ada" } });
    const mine = { "memos.read": true, "memos.remove": false } as const;
    for (const key of ["memos.read", "memos.remove"] as const) {
      const scope = await ctx.scope(key);
      assert(scope.ok);
      const listed = memory().compile(scope.plan);
      for (const row of rows) {
        const accepted = (await ctx.check(key, row._id)).ok;
        assertEquals(accepted, (row._id === "memo:mine") === mine[key]);
        assertEquals(listed(row), accepted, `${name} ${key} ${row._id}`);
      }
    }
  }
});

test("list: what its read action forbids or rules out is left out of the query", async () => {
  type Memo = {
    readonly _id: string;
    readonly by: string;
    readonly size: number;
  };
  const rows: readonly Memo[] = [
    { _id: "memo:mine", by: "account:ada", size: 1 },
    { _id: "memo:small", by: "account:bob", size: 1 },
    { _id: "memo:large", by: "account:bob", size: 9 },
  ];
  const memo = entity("memo", {
    load: (id): Memo | undefined => rows.find((row) => row._id === id),
    conditions: { owned: { owner: "by" } },
  });
  const small = defineRule({
    name: "small",
    perDocument: true,
    check: async (context) => ((await context.doc()) as Memo).size < 5,
    rows: () => ({ size: { $lt: 5 } }),
  });
  const memos = permissions(memo, "memos", {
    read: action({ forbid: ["owned"], rules: [small] }),
    list: list("read"),
  });
  const ctx = createSystem({
    permissions: [memos],
    providers: [() => [memos.grant("list", { on: ALL })]],
  }).context({ subject: { id: "account:ada" } });
  const scope = await ctx.scope("memos.list");
  assert(scope.ok);
  const listed = memory().compile(scope.plan);
  for (const row of rows) {
    const expected = row._id === "memo:small";
    assertEquals(listed(row), expected, row._id);
    assertEquals((await scope.project(row)) !== null, expected, row._id);
    assertEquals((await ctx.check("memos.list", row._id)).ok, expected);
  }
});

test("rule: one that looks at the document's id is refused in a list, whatever it answers there", async () => {
  const memo = entity("memo", { load: (id) => ({ _id: id }) });
  const space = entity("space", {});
  const page = space.child("page", { load: (_space, id) => ({ _id: id }) });
  const answers = {
    decidable: (context: RuleContext) => !context.decidable,
    ids: (context: RuleContext) => context.ids.at(-1) !== "memo:x",
    doc: async (context: RuleContext) => {
      try {
        await context.doc();
        return false;
      } catch {
        return true;
      }
    },
  };
  for (const [name, check] of Object.entries(answers)) {
    const memos = permissions(memo, "memos", {
      read: action({ rules: [defineRule({ name, check })] }),
    });
    const ctx = createSystem({
      permissions: [memos],
      providers: [() => [memos.grant("read", { on: ALL })]],
    }).context({ subject: { id: "account:ada" } });
    assertEquals((await ctx.check("memos.read", "memo:x")).ok, false, name);
    assertEquals(await ctx.could("memos.read"), true, name);
    assertEquals(await ctx.reach("memos.read"), "some", name);
    assertEquals(await ctx.scope("memos.read"), {
      ok: false,
      reasons: [
        `rule "${name}" of "memos.read" decides per document and declares no rows`,
      ],
    });
  }

  const parentOnly = defineRule({
    name: "parent-only",
    check: ({ ids }) => ids[0] === "space:1",
  });
  const pagesOf = permissions(page, "pages", {
    read: action({ rules: [parentOnly] }),
  });
  const ctx = createSystem({
    permissions: [pagesOf],
    providers: [() => [pagesOf.grant("read", { on: ALL })]],
  }).context({ subject: { id: "account:ada" } });
  assertEquals((await ctx.scope("pages.read", "space:1")).ok, true);
  assertEquals((await ctx.scope("pages.read", "space:2")).ok, false);
});

test("rule: a no given because the document is not known yet hides nothing a check accepts", async () => {
  const memo = entity("memo", { load: (id) => ({ _id: id }) });
  const checks = {
    decidable: (context: RuleContext) => context.decidable,
    ids: (context: RuleContext) => context.ids[0] === "memo:x",
    doc: async (context: RuleContext) => (await context.doc()) !== null,
  };
  for (const [name, check] of Object.entries(checks)) {
    const memos = permissions(memo, "memos", {
      read: action({ rules: [defineRule({ name, check })] }),
    });
    const errors: unknown[] = [];
    const ctx = createSystem({
      permissions: [memos],
      providers: [() => [memos.grant("read", { on: ALL })]],
      hooks: { onError: (event) => errors.push(event) },
    }).context({ subject: { id: "account:ada" } });
    assertEquals((await ctx.check("memos.read", "memo:x")).ok, true, name);
    assertEquals(await ctx.could("memos.read"), true, name);
    assertEquals(await ctx.reach("memos.read"), "some", name);
    assertEquals((await ctx.scope("memos.read")).ok, false, name);
    assertEquals(errors, [], name);
  }
});

test("list: a rule of its read action sees the key of that action", async () => {
  const memo = entity("memo", { load: (id) => ({ _id: id }) });
  const keys: string[] = [];
  const notRead = defineRule({
    name: "not-read",
    check: ({ key, grant }) => {
      keys.push(`${key} ${grant.key}`);
      return key !== "memos.read";
    },
  });
  const memos = permissions(memo, "memos", {
    read: action({ rules: [notRead] }),
    list: list("read", { rules: [notRead] }),
  });
  const ctx = createSystem({
    permissions: [memos],
    providers: [() => [memos.grant("list", { on: ALL })]],
  }).context({ subject: { id: "account:ada" } });
  assertEquals((await ctx.scope("memos.list")).ok, false);
  assertEquals(keys, ["memos.list memos.list", "memos.read memos.read"]);
});

test("list: a condition its read action does not know refuses the query, unless every row can be read", async () => {
  const memo = entity("memo", { load: (id) => ({ _id: id }) });
  const bulk = defineRule({ name: "bulk", when: "bulk", check: () => true });
  const memos = permissions(memo, "memos", {
    read: action(),
    list: list("read", { rules: [bulk] }),
  });
  const bulkGrant: Grant = {
    key: "memos.list",
    on: ["memo:*"],
    when: ["bulk"],
  };
  const scopeWith = (...grants: Grant[]) =>
    createSystem({ permissions: [memos], providers: [() => grants] })
      .context({ subject: { id: "account:ada" } })
      .scope("memos.list");
  const reasons = [
    'condition "bulk" of "memos.list" is unknown to "memos.read", which would drop the rows it lists',
  ];
  assertEquals(await scopeWith(bulkGrant), { ok: false, reasons });
  assertEquals(
    await scopeWith(bulkGrant, memos.grant("read", { on: "memo:1" })),
    { ok: false, reasons },
  );
  for (const key of ["read", "list"] as const) {
    const scope = await scopeWith(bulkGrant, memos.grant(key, { on: ALL }));
    assert(scope.ok, key);
    assertEquals(await scope.project({ _id: "memo:1" }), { _id: "memo:1" });
  }
});

test("ids without a type are named as the mistake, by a check and by a list", async () => {
  const memo = entity("memo", {
    load: (id): { _id: unknown } => ({ _id: id }),
  });
  const memos = permissions(memo, "memos", {
    read: action({ fields: "doc" }),
    list: list("read"),
  });
  const contextWithOn = (on: string) =>
    createSystem({
      permissions: [memos],
      providers: [() => [{ key: "memos.list", on: [on] }]],
    }).context({ subject: { id: "ada" } });
  const problem = (id: string) =>
    `the id ${id} has no type: a "memo" is named like "memo:*", or as the "refs" of its entity says`;

  const ctx = contextWithOn("memo:*");
  assertEquals(await ctx.check("memos.read", "42"), {
    ok: false,
    reasons: ["no matching grant", problem('"42"')],
  });
  const scope = await ctx.scope("memos.list");
  assert(scope.ok);
  for (const id of ["42", 42]) {
    await assertRejects(
      () => scope.projectAll([{ _id: "memo:1" }, { _id: id }]),
      Error,
      `scope(memos.list): ${problem(JSON.stringify(id))}`,
    );
  }
  assertEquals(await scope.projectAll([{ _id: "memo:1" }, { _id: "page:1" }]), [
    { _id: "memo:1" },
  ]);

  const everything = await contextWithOn("*").scope("memos.list");
  assert(everything.ok);
  assertEquals(await everything.projectAll([{ _id: "42" }]), [{ _id: "42" }]);

  const space = entity("space", {});
  const pagesOf = permissions(space.child("page", {}), "pages", {
    read: action(),
  });
  const inSpace = await createSystem({
    permissions: [pagesOf],
    providers: [() => [pagesOf.grant("read", { on: ALL })]],
  })
    .context({ subject: { id: "ada" } })
    .scope("pages.read", "1");
  assert(!inSpace.ok);
  assert(inSpace.reasons.at(-1)?.includes('the id "1" has no type'));
});

test("reach: an empty condition restricts no row", async () => {
  const ctx = contextWith(pages.grant("read", { on: ALL, where: {} }));
  assertEquals(await ctx.reach("pages.read"), "all");
});

test("check: a list given as the input is reduced to the granted fields", async () => {
  const ctx = contextWith(
    pages.grant("update", { on: [W1, ALL], fields: { title: true } }),
  );
  const result = await ctx.check("pages.update", W1, "page:a1", {
    input: [{ title: "New", status: "published" }],
  });
  assert(result.ok);
  assertEquals(result.input, [{ title: "New" }]);
});

test("project: a list grant keeps its field list when read projects nothing", async () => {
  const files = permissions(pageEntity, "files", {
    read: action(),
    list: list("read"),
  });
  const ctx = createSystem({
    permissions: [files],
    providers: [
      () => [files.grant("list", { on: [W1, ALL], fields: { title: true } })],
    ],
  }).context({ subject: { id: "account:ada" } });
  const scope = await ctx.scope("files.list", W1);
  assert(scope.ok);
  assertEquals(await scope.project(pageRows[0]), { title: "Title of page:a1" });
});

test("grant: a malformed condition on a parent never reaches the parent's list", async () => {
  const room = entity("room", { load: (id) => ({ _id: id, n: "x" }) });
  const desk = room.child("desk", { load: (_room, id) => ({ _id: id }) });
  const rooms = permissions(room, "rooms", { list: action() });
  const desks = permissions(desk, "desks", {
    create: action({ on: "parent" }),
    open: bundle(["create", external("rooms.list")], { on: "parent" }),
  });
  const scopeOf = async (condition: Condition) => {
    const ctx = createSystem({
      permissions: [rooms, desks],
      providers: [
        () => [
          { key: "desks.open", on: ["room:*"], parents: { room: condition } },
          { key: "rooms.list", on: ["room:1"] },
        ],
      ],
    }).context({ subject: { id: "account:ada" } });
    const scope = await ctx.scope("rooms.list");
    assert(scope.ok);
    return filterOf(scope.query);
  };
  assertEquals(await scopeOf({ n: { $in: "x" } }), { _id: "room:1" });
  assertEquals(await scopeOf({ n: "x" }), {
    $or: [{ _id: "room:1" }, { n: "x" }],
  });
});

test("scope: a pattern reaches the query as it was written", async () => {
  const note = entity("note", { load: (id) => ({ _id: id, text: "É\n" }) });
  const notes = permissions(note, "notes", { list: action() });
  const patterns = [
    { $regex: "\\u00c9$" },
    { $regex: "^[\\w-\\.]+@", $options: "i" },
    /(?<=a+)b/g,
    /^a.b$/s,
    { $not: /\s/ },
    { $eq: /x/ },
  ];
  for (const text of patterns) {
    const ctx = createSystem({
      permissions: [notes],
      providers: [() => [notes.grant("list", { on: ALL, where: { text } })]],
    }).context({ subject: { id: "account:ada" } });
    const scope = await ctx.scope("notes.list");
    assert(scope.ok);
    assertEquals(filterOf(scope.query), { text });
  }
});

test("an empty reference stands for nothing", async () => {
  assertEquals(typedRefs.covers("", "page:a1"), false);
  assertEquals(typedRefs.overlaps(W1, ""), false);
  assertEquals(typedRefs.overlaps("page:*", ""), false);
  const ctx = contextWith(pages.grant("list", { on: [W1, ALL] }));
  assertEquals(await ctx.could("pages.list", ""), false);
  assertEquals((await ctx.scope("pages.list", "")).ok, false);
});

test("grant: a wildcard is one star at the end, anything else is refused", async () => {
  for (const segment of ["page:**", "page:a**", "page:*a", "page:a*b", "**"]) {
    const odd: Grant = { key: "pages.list", on: [W1, segment] };
    const ctx = contextWith(odd);
    assertEquals((await ctx.check("pages.list", W1, "page:a1")).ok, false);
    assertEquals((await ctx.scope("pages.list", W1)).ok, false);
    assertEquals(await ctx.reach("pages.list", W1), "none");
    const system = createSystem({ permissions: [pages] });
    const every: Grant = { key: "pages.list", on: [W1, "page:*"] };
    assertEquals(system.delegation.covers(odd, every), false);
    assertEquals(system.delegation.refusal([every], odd)?.code, "invalid");
    assertEquals(typedRefs.covers(segment, "page:*"), false);
  }
});
