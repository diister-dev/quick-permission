import process from "node:process";
import { test } from "node:test";
import { type Db, Long, MongoClient, ObjectId } from "mongodb";
import { holds } from "../condition/condition.ts";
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
  mongo,
  permissions,
} from "../mod.ts";
import { assert, assertEquals } from "./+assert.ts";
import { filterOf } from "./+query.ts";

const MONGO_URL =
  process.env.MONGO_URL ?? "mongodb://localhost:27017/?directConnection=true";
const SEED = Number(process.env.QP_SEED ?? 1);
const LIMIT = { timeout: 60_000 };
const ROUNDS = Number(process.env.QP_ROUNDS ?? 50);

type Row = { readonly _id: string; readonly [field: string]: unknown };
type Fields = Record<string, unknown>;

const SPACES = ["space:1", "space:2"] as const;
const PEOPLE = ["user:1", "user:2", "user:3"] as const;

function generator(seed: number) {
  let state = seed;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const chance = (odds: number): boolean => next() < odds;
  const pick = <T>(items: readonly T[]): T =>
    items[Math.floor(next() * items.length)];
  const some = <T>(items: readonly T[], most: number): T[] =>
    Array.from({ length: Math.floor(next() * (most + 1)) }, () => pick(items));
  return { chance, pick, some };
}

type Random = ReturnType<typeof generator>;

const STATUSES = ["draft", "live", null];
const HEX = "64b000000000000000000001";
const MARKS = [
  1,
  2,
  Long.fromNumber(1),
  new Date(1),
  new Date(2),
  "1",
  HEX,
  new ObjectId(HEX),
];

function documentOf({ chance, pick, some }: Random, index: number): Row {
  return {
    _id: `doc:${pick(["a", "b"])}${index}`,
    spaceId: pick(SPACES),
    title: `title ${index}`,
    ...(chance(0.8) && { status: pick(STATUSES) }),
    ...(chance(0.8) && { size: pick([0, 1, 2]) }),
    ...(chance(0.8) && { tags: some(["x", "y", "z"], 3) }),
    ...(chance(0.8) && {
      authorId: chance(0.15)
        ? some(PEOPLE, 2)
        : pick([...PEOPLE, "user:gone", null]),
    }),
    ...(chance(0.8) && {
      readers: chance(0.15) ? pick(PEOPLE) : some(PEOPLE, 2),
    }),
    ...(chance(0.8) && {
      shares: some(PEOPLE, 3).map((who) =>
        chance(0.1)
          ? pick([who, null])
          : {
              ...(chance(0.8) && { who }),
              ...(chance(0.5) && { revokedAt: new Date(pick([1, 2])) }),
            },
      ),
    }),
    ...(chance(0.8) && {
      teams: some(PEOPLE, 3).map((lead) => ({
        ...(chance(0.8) && { members: some([...PEOPLE, null], 3) }),
        ...(chance(0.8) && {
          roles: some(PEOPLE, 2).map((who) => ({ who, level: pick([1, 2]) })),
        }),
        lead,
      })),
    }),
    ...(chance(0.8) && { mark: pick(MARKS) }),
    ...(chance(0.5) && {
      grid: some([0, 1, 2], 2).map((length) => some([1, 2], length)),
    }),
  };
}

function clause({ chance, pick, some }: Random): Condition {
  return pick<() => Condition>([
    () => ({ status: pick(STATUSES) }),
    () => ({ status: { [pick(["$ne", "$eq"])]: pick(STATUSES) } }),
    () => ({ status: { [pick(["$in", "$nin"])]: some(STATUSES, 2) } }),
    () => ({ status: { $exists: chance(0.5) } }),
    () => ({ status: { $not: { $regex: "^d" } } }),
    () => ({ size: { [pick(["$gt", "$gte", "$lt", "$lte"])]: 1 } }),
    () => ({ mark: pick(MARKS) }),
    () => ({ mark: { [pick(["$ne", "$gt", "$gte", "$lt"])]: pick(MARKS) } }),
    () => ({ mark: { [pick(["$in", "$nin"])]: some(MARKS, 2) } }),
    () => ({
      mark: { $type: pick(["number", "string", "date", "objectId", "object"]) },
    }),
    () => ({ tags: pick(["x", "y"]) }),
    () => ({ tags: { [pick(["$all", "$in", "$nin"])]: some(["x", "y"], 2) } }),
    () => ({ tags: { $size: pick([0, 1, 2]) } }),
    () => ({
      "shares.who": { [pick(["$ne", "$eq"])]: pick([...PEOPLE, null]) },
    }),
    () => ({
      [pick(["shares.who", "shares.0.who"])]: {
        [pick(["$in", "$nin"])]: some([...PEOPLE, null], 2),
      },
    }),
    () => ({ "shares.who": null }),
    () => ({ "shares.revokedAt": { $exists: chance(0.5) } }),
    () => ({ "shares.revokedAt": { $lte: new Date(1) } }),
    () => ({
      shares: {
        $elemMatch: { who: pick(PEOPLE), revokedAt: { $exists: false } },
      },
    }),
    () => ({
      "teams.members": {
        $elemMatch: { [pick(["$eq", "$ne"])]: pick([...PEOPLE, null]) },
      },
    }),
    () => {
      const inner = pick([{ $size: 0 }, { $elemMatch: { $eq: 1 } }]);
      return { grid: { $elemMatch: chance(0.5) ? inner : { $not: inner } } };
    },
    () => ({ "teams.members": { $size: pick([0, 1, 2]) } }),
    () => ({
      "teams.members": {
        [pick(["$all", "$in", "$nin"])]: some([...PEOPLE, null], 2),
      },
    }),
    () => ({
      "teams.roles": { $elemMatch: { who: pick(PEOPLE), level: 2 } },
    }),
    () => ({
      teams: {
        $elemMatch: { "roles.who": pick(PEOPLE), members: { $ne: null } },
      },
    }),
  ])();
}

function negated({ chance }: Random, condition: Condition): Condition {
  const entries = Object.entries(condition);
  const operators = entries.every(
    ([, value]) =>
      value !== null &&
      typeof value === "object" &&
      Object.keys(value)[0]?.startsWith("$"),
  );
  return operators && chance(0.6)
    ? Object.fromEntries(
        entries.map(([field, value]) => [field, { $not: value }]),
      )
    : { $nor: [condition] };
}

function conditionOf(random: Random, depth = 0): Condition {
  const { chance, pick } = random;
  const own = (): Condition =>
    depth < 2 ? conditionOf(random, depth + 1) : clause(random);
  if (chance(0.25)) return { [pick(["$and", "$or", "$nor"])]: [own(), own()] };
  return chance(0.3) ? negated(random, own()) : clause(random);
}

const FIELD_LISTS = [
  { _id: true, title: true },
  { _id: true, status: true, shares: { who: true } },
  { shares: { revokedAt: true }, tags: true },
] as const;

const small: Condition = { size: { $lte: 1 } };
const RULES = [
  defineRule({
    name: "small-only",
    when: "small",
    perDocument: true,
    check: async (context) => holds(small, await context.doc()),
    rows: () => small,
  }),
  defineRule({
    name: "titled-only",
    when: "titled",
    perDocument: true,
    check: async (context) => !holds({ title: "title 1" }, await context.doc()),
  }),
  defineRule({
    name: "odd-readers",
    when: "odd",
    check: (context) => context.subject.id !== "user:2",
  }),
  defineRule({
    name: "first-space",
    when: "first",
    check: ({ ids }) => ids[0] === SPACES[0],
  }),
  defineRule({
    name: "hasty",
    when: "hasty",
    check: async (context) =>
      !context.decidable || holds(small, await context.doc()),
  }),
  defineRule({
    name: "wary",
    when: "wary",
    check: async (context) =>
      context.decidable && holds(small, await context.doc()),
  }),
  defineRule({
    name: "by-id",
    when: "byId",
    check: ({ ids }) => !ids[1].endsWith("1"),
  }),
];
const LISTED = [
  "author",
  "reader",
  "same",
  "small",
  "odd",
  "first",
  "lead",
  "crew",
];
const UNLISTED = ["guessed", "titled", "hasty", "wary", "byId"];
const DROPPED = ["seen", "writer", "watcher"];

async function world(db: Db, random: Random) {
  for (const name of ["documents", "links", "members"]) {
    await db.collection(name).deleteMany({});
  }
  const documents = Array.from({ length: 60 }, (_, index) =>
    documentOf(random, index),
  );
  const links = Array.from({ length: 40 }, (_, index) => ({
    _id: `link:${index}`,
    kind: random.pick(["share", "comment"]),
    documentId: random.pick(documents)._id,
    audience: random.pick(["public", "team"]),
  }));
  const members = [...PEOPLE, null, undefined].map((userId, index) => ({
    _id: `member:${index}`,
    ...(userId !== undefined && { userId }),
    team: random.pick(["red", "blue"]),
  }));
  const spaces = SPACES.map((_id) => ({ _id, open: random.chance(0.5) }));
  await db.collection<Row>("documents").insertMany(documents);
  await db.collection<Row>("links").insertMany(links);
  await db.collection<Row>("members").insertMany(members);

  const space = entity("space", {
    load: (id) => spaces.find((row) => row._id === id),
  });
  const doc = space.child("doc", {
    load: (spaceId, id) =>
      documents.find((row) => row._id === id && row.spaceId === spaceId),
    relations: {
      links: {
        localField: "_id",
        foreignField: "documentId",
        foreignCollection: "links",
        only: { kind: "share" },
        load: (row) =>
          links.filter(
            (link) => link.documentId === row._id && link.kind === "share",
          ),
      },
      authors: {
        localField: "authorId",
        foreignField: "userId",
        foreignCollection: "members",
        load: (row) =>
          members.filter(
            (member) =>
              typeof member.userId === "string" &&
              [row.authorId].flat().includes(member.userId),
          ),
      },
    },
    conditions: {
      author: { owner: "authorId" },
      reader: { member: "readers" },
      same: { self: true },
      lead: { owner: "teams.lead" },
      crew: { member: "teams.members" },
      guessed: { test: (row) => row.size === 1, whenUnknown: "allow" },
      seen: { test: (row) => row.size === 1 },
      writer: { owner: (row) => String([row.authorId].flat()[0]) },
      watcher: { member: (row) => [row.readers].flat().map(String) },
    },
  });
  const forbidden = () =>
    random.some(
      [
        "author",
        "reader",
        "same",
        "lead",
        "crew",
        "guessed",
        "seen",
        "writer",
      ] as const,
      2,
    );
  const docs = permissions(doc, "docs", {
    read: action({
      fields: "doc",
      forbid: random.chance(0.6) ? [] : forbidden(),
      rules: RULES,
    }),
    list: list("read"),
    remove: action({
      forbid: random.chance(0.6) ? ["reader"] : forbidden(),
      rules: RULES,
    }),
    every: bundle(["list", "remove"]),
  });
  const rooms = permissions(space, "spaces", {
    manage: bundle([external("docs.every")]),
  });
  return { documents, docs, doc, rooms };
}

type World = Awaited<ReturnType<typeof world>>;

function grantOf(random: Random, { rooms }: World, id: string): Grant {
  const { chance, pick } = random;
  if (chance(0.1)) {
    return rooms.grant("manage", {
      id,
      on: pick([ALL, ...SPACES]),
      ...(chance(0.5) && { where: { open: true } }),
    });
  }
  const names = pick([LISTED, LISTED, LISTED, UNLISTED, DROPPED]);
  return {
    key: `docs.${pick(["read", "list", "list", "remove", "remove", "every"])}`,
    id,
    on: [
      pick(["space:*", ...SPACES]),
      pick(["doc:*", "doc:*", "doc:*", "doc:a*", "doc:a1", "doc:b2"]),
    ],
    ...(chance(0.6) && { where: conditionOf(random) }),
    ...(chance(0.2) && { parents: { space: { open: { $ne: true } } } }),
    ...(chance(0.25) && {
      related: chance(0.5)
        ? { links: { audience: pick(["public", "team"]) } }
        : { authors: { team: pick(["red", "blue"]) } },
    }),
    ...(chance(0.35) && { when: [pick(names), pick(names)] }),
  };
}

function withFields(random: Random, grant: Grant): Grant {
  return !["docs.read", "docs.list"].includes(grant.key) || random.chance(0.3)
    ? grant
    : { ...grant, fields: random.pick(FIELD_LISTS) };
}

function leaves(value: unknown, path = ""): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => leaves(item, `${path}/${index}`));
  }
  if (
    value !== null &&
    typeof value === "object" &&
    !(value instanceof Date) &&
    Object.keys(value).length > 0
  ) {
    return Object.entries(value).flatMap(([key, item]) =>
      leaves(item, `${path}/${key}`),
    );
  }
  return [path];
}

const holdsAValue = (doc: Fields) => (path: string) => {
  let current: unknown = doc;
  for (const part of path.slice(1).split("/")) {
    if (current === null || typeof current !== "object") return false;
    current = (current as Fields)[part];
  }
  return current !== undefined && leaves(current)[0] === "";
};

test(
  "a check, a MongoDB list, a memory list and a projection agree",
  LIMIT,
  async () => {
    const client = new MongoClient(MONGO_URL);
    await client.connect();
    const db = client.db(`qp_agreement_${process.pid}_${SEED}`);
    try {
      const random = generator(SEED);
      let here = await world(db, random);
      let shown = 0;
      let refused = 0;

      for (let round = 0; round < ROUNDS; round++) {
        if (round > 0 && round % 10 === 0) here = await world(db, random);
        const grants = Array.from(
          { length: random.pick([1, 1, 2, 3]) },
          (_, index) => withFields(random, grantOf(random, here, `g${index}`)),
        );
        const subject = { id: random.pick([...PEOPLE, "doc:a1", "doc:b2"]) };
        const contextOf = (held: readonly Grant[]) =>
          createSystem({
            permissions: [here.docs, here.rooms],
            providers: [() => held],
            storage: mongo(),
          }).context({ subject });
        const ctx = contextOf(grants);
        // The declared default of a condition without rows: a list never shows
        // what it alone opens.
        const listable = contextOf(
          grants.filter(
            (grant) => !grant.when?.some((name) => DROPPED.includes(name)),
          ),
        );
        const alone = grants.map((grant) => contextOf([grant]));
        const spaceId = random.pick(SPACES);
        const rows = here.documents.filter((row) => row.spaceId === spaceId);
        const story = () =>
          `QP_SEED=${SEED} round ${round}: ${subject.id} ${spaceId} ${JSON.stringify(grants)}`;

        for (const key of ["docs.list", "docs.remove"] as const) {
          const accepted = async (by: typeof ctx) => {
            const ids: string[] = [];
            for (const row of rows) {
              const answer = await by.check(key, spaceId, row._id);
              if (answer.ok) ids.push(row._id);
            }
            return ids.sort();
          };
          const checked = await accepted(listable);
          shown += checked.length;
          const allowedOneByOne = await accepted(ctx);

          const reach = await ctx.reach(key, spaceId);
          assertEquals(await ctx.could(key, spaceId), reach !== "none");
          if (reach === "all") {
            assertEquals(allowedOneByOne.length, rows.length, story());
          }
          if (reach === "none") assertEquals(checked, [], story());

          const scope = await ctx.scope(key, spaceId);
          if (!scope.ok && scope.reasons[0]?.includes("decides per document")) {
            refused++;
            continue;
          }
          const listed = scope.ok
            ? await db
                .collection<Row>("documents")
                .aggregate<Row>([
                  { $match: { spaceId } },
                  ...("stages" in scope.query
                    ? scope.query.stages
                    : [{ $match: scope.query.filter }]),
                ])
                .toArray()
            : [];
          assertEquals(
            listed.map((row) => row._id).sort(),
            checked,
            `${key}: the MongoDB list and the check, ${story()}`,
          );
          if (!scope.ok) continue;

          const inMemory = memory().compile(scope.plan);
          const kept: string[] = [];
          for (const row of rows) {
            const joined = new Map<string, readonly unknown[]>();
            for (const relation of here.doc.relations.values()) {
              joined.set(relation.id, await relation.source.load(row, spaceId));
            }
            if (inMemory(row, (relation) => joined.get(relation.id) ?? [])) {
              kept.push(row._id);
            }
          }
          assertEquals(
            kept.sort(),
            checked,
            `${key}: the memory list and the check, ${story()}`,
          );

          if (key !== "docs.list") continue;
          for (const row of rows) {
            const projected = await scope.project(row);
            assertEquals(
              projected !== null,
              allowedOneByOne.includes(row._id),
              `the projection and the check, ${story()}`,
            );
            if (projected === null) continue;
            const allowed = new Set<string>();
            for (const single of alone) {
              const own = await single.check("docs.read", spaceId, row._id);
              if (own.ok) for (const path of leaves(own.doc)) allowed.add(path);
            }
            assertEquals(
              leaves(projected).filter(holdsAValue(row)).sort(),
              [...allowed].filter(holdsAValue(row)).sort(),
              `the fields of ${row._id}, ${story()}`,
            );
          }
        }
      }
      assert(shown > 0, "the grants never showed a document");
      assert(refused < ROUNDS, "most lists were refused");
    } finally {
      await db.dropDatabase();
      await client.close();
    }
  },
);

test(
  "conditions 40 groups deep, and bounds on lists, are listed",
  LIMIT,
  async () => {
    const client = new MongoClient(MONGO_URL);
    await client.connect();
    const db = client.db(`qp_deep_${process.pid}`);
    try {
      await db.dropDatabase();
      const rows = [
        { _id: "doc:a", at: [0], kind: 1 },
        { _id: "doc:b", at: [1, 2], kind: 2 },
        { _id: "doc:c", at: { x: 1 }, kind: 1 },
        { _id: "doc:d", at: [], kind: 3 },
      ];
      await db.collection<Row>("docs").insertMany(rows);
      const doc = entity("doc", {
        load: (id) => rows.find((row) => row._id === id),
      });
      const docs = permissions(doc, "docs", { read: action() });
      let deep: Condition = { kind: 1 };
      for (let level = 0; level < 40; level++) deep = { $or: [deep] };
      const cases = [
        [deep, ["doc:a", "doc:c"]],
        [{ at: { $lt: [1] } }, ["doc:a", "doc:d"]],
        [{ at: { $gte: [1, 2] } }, ["doc:b"]],
        [{ at: { $gt: {} } }, ["doc:c"]],
        [{ $or: [{ kind: 3 }, { at: { $eq: { $regex: 1 } } }] }, ["doc:d"]],
      ] as const;
      for (const [where, ids] of cases) {
        const scope = await createSystem({
          permissions: [docs],
          providers: [
            () => [
              docs.grant("read", { on: ALL, where }),
              docs.grant("read", { on: "doc:none" }),
            ],
          ],
        })
          .context({ subject: { id: "user:1" } })
          .scope("docs.read");
        assert(scope.ok);
        const listed = await db
          .collection<Row>("docs")
          .find(filterOf(scope.query))
          .toArray();
        const label = JSON.stringify(where);
        assertEquals(
          listed.map((row) => row._id),
          [...ids],
          label,
        );
        const inMemory = memory().compile(scope.plan);
        assertEquals(
          rows.filter((row) => inMemory(row)).map((row) => row._id),
          [...ids],
          label,
        );
      }
    } finally {
      await db.dropDatabase();
      await client.close();
    }
  },
);

const MALFORMED: readonly Condition[] = [
  { kind: { $in: "x" } },
  { kind: { $nin: null } },
  { kind: { $in: [{ $gt: 1 }] } },
  { kind: { $all: [1, { $elemMatch: { $eq: 1 } }] } },
  { $and: [] },
  { $or: "x" },
  { $and: [new Date(0)] },
  { $and: [1] },
  { $eq: "x" },
  { kind: { $or: [{ $eq: 1 }] } },
  { kind: { $gt: 1, other: 2 } },
  { kind: { other: 2, $gt: 1 } },
  { kind: { $not: "x" } },
  { kind: { $not: {} } },
  { kind: { $elemMatch: "x" } },
  { kind: { $size: -1 } },
  { kind: { $size: "1" } },
  { kind: { $exists: "" } },
  { kind: { $type: "text" } },
  { kind: { $regex: 1 } },
  { kind: { $regex: "(" } },
  { kind: { $regex: "a", $options: "x" } },
  { kind: { $options: "i" } },
  { kind: { $ne: /a/ } },
  { kind: new Date(Number.NaN) },
  { kind: 1n << 70n },
  { "ki\0nd": 1 },
  { kind: (() => true) as unknown },
  { _bsontype: "x" },
  { kind: { _bsontype: "ObjectId" } },
  { kind: { $ne: { inner: { _bsontype: "x" } } } },
  { $or: [{ kind: { $in: [{ _bsontype: "Long", low: 1 }] } }] },
  { $or: [{ kind: 1 }, { $nor: [{ kind: { $in: "x" } }] }] },
];

test(
  "a malformed stored condition costs its own grant, not the list",
  LIMIT,
  async () => {
    const client = new MongoClient(MONGO_URL);
    await client.connect();
    const db = client.db(`qp_malformed_${process.pid}`);
    try {
      await db.dropDatabase();
      const ids = ["doc:a", "doc:b"];
      await db.collection<Row>("docs").insertMany(ids.map((_id) => ({ _id })));
      const doc = entity("doc", { load: (id) => ({ _id: id }) });
      const docs = permissions(doc, "docs", { read: action() });
      for (const [index, where] of MALFORMED.entries()) {
        const label = `case ${index}`;
        const rejected: (string | undefined)[] = [];
        const ctx = createSystem({
          permissions: [docs],
          providers: [
            () => [
              { id: "odd", key: "docs.read", on: ["doc:*"], where },
              docs.grant("read", { id: "good", on: "doc:b" }),
            ],
          ],
          hooks: { onGrantRejected: ({ grant }) => rejected.push(grant.id) },
        }).context({ subject: { id: "user:1" } });
        const scope = await ctx.scope("docs.read");
        assert(scope.ok, label);
        const rows = await db
          .collection<Row>("docs")
          .find(filterOf(scope.query))
          .toArray();
        assertEquals(
          rows.map((row) => row._id),
          ["doc:b"],
          label,
        );
        assertEquals((await ctx.check("docs.read", "doc:a")).ok, false, label);
        assertEquals(rejected, ["odd"], label);
      }
    } finally {
      await db.dropDatabase();
      await client.close();
    }
  },
);

test(
  "a prefix MongoDB cannot take as a pattern never breaks the list",
  LIMIT,
  async () => {
    const client = new MongoClient(MONGO_URL);
    await client.connect();
    const db = client.db(`qp_prefix_${process.pid}`);
    try {
      await db.dropDatabase();
      const ids = ["doc:a.c$-1", "doc:abc$-1", "doc:b", "doc:n\0-1", "doc:n-1"];
      await db.collection<Row>("docs").insertMany(ids.map((_id) => ({ _id })));
      const doc = entity("doc", { load: (id) => ({ _id: id }) });
      const docs = permissions(doc, "docs", { read: action() });
      const listed = async (...targets: string[]) => {
        const ctx = createSystem({
          permissions: [docs],
          providers: [() => targets.map((on) => docs.grant("read", { on }))],
        }).context({ subject: { id: "user:1" } });
        const scope = await ctx.scope("docs.read");
        if (!scope.ok) return null;
        const rows = await db
          .collection<Row>("docs")
          .find(filterOf(scope.query))
          .toArray();
        return rows.map((row) => row._id);
      };
      const endless = `doc:${"a".repeat(40_000)}*`;
      assertEquals(await listed("doc:a.c$-*"), ["doc:a.c$-1"]);
      assertEquals(await listed("doc:n\0*"), ["doc:n\0-1"]);
      assertEquals(await listed(endless, "doc:b"), ["doc:b"]);
      assertEquals(await listed(endless), null);
    } finally {
      await db.dropDatabase();
      await client.close();
    }
  },
);

test(
  "a condition on the owner or the members lists only what a check accepts",
  LIMIT,
  async () => {
    const client = new MongoClient(MONGO_URL);
    await client.connect();
    const db = client.db(`qp_people_${process.pid}`);
    try {
      await db.dropDatabase();
      const people: Row[] = [
        { _id: "doc:one", person: "user:1" },
        { _id: "doc:list", person: ["user:2", "user:1"] },
        { _id: "doc:other", person: ["user:2"] },
        { _id: "doc:none" },
      ];
      await db.collection<Row>("people").insertMany(people);
      const doc = entity("doc", {
        load: (id): Row & { person?: unknown } =>
          people.find((row) => row._id === id) ?? { _id: id },
        conditions: {
          owned: { owner: "person" },
          shared: { member: "person" },
        },
      });
      const docs = permissions(doc, "docs", { read: action() });
      const expected = { owned: ["doc:one"], shared: ["doc:list"] } as const;
      for (const name of ["owned", "shared"] as const) {
        const ctx = createSystem({
          permissions: [docs],
          providers: [() => [docs.grant("read", { on: ALL, when: [name] })]],
        }).context({ subject: { id: "user:1" } });
        const checked: string[] = [];
        for (const row of people) {
          if ((await ctx.check("docs.read", row._id)).ok) checked.push(row._id);
        }
        const scope = await ctx.scope("docs.read");
        assert(scope.ok);
        const listed = await db
          .collection<Row>("people")
          .find(filterOf(scope.query))
          .toArray();
        const inMemory = memory().compile(scope.plan);
        assertEquals(checked, [...expected[name]]);
        assertEquals(
          listed.map((row) => row._id),
          checked,
        );
        assertEquals(
          people.filter((row) => inMemory(row)).map((row) => row._id),
          checked,
        );
      }
    } finally {
      await db.dropDatabase();
      await client.close();
    }
  },
);
