import { test } from "node:test";
import {
  action,
  bundle,
  createSystem,
  entity,
  type Grant,
  list,
  memory,
  permissions,
} from "../mod.ts";
import { assert, assertEquals } from "./+assert.ts";

type Doc = Readonly<Record<string, unknown>> & { readonly _id: string };

const SPACES = ["space:1", "space:2"];
const STATUSES = ["draft", "published", "archived"];
const SUBJECTS = ["user:1", "user:2"];
const FIELDS = ["_id", "status", "ownerId", "tags"];

function randomOf(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const below = (limit: number) => Math.floor(next() * limit);
  const pick = <T>(items: readonly T[]): T => items[below(items.length)];
  const chance = (probability: number) => next() < probability;
  const shuffled = <T>(items: readonly T[]): T[] =>
    items
      .map((item) => ({ item, at: next() }))
      .sort((a, b) => a.at - b.at)
      .map(({ item }) => item);
  return { below, pick, chance, shuffled };
}

type Random = ReturnType<typeof randomOf>;

const pages: readonly (Doc & { readonly spaceId: string })[] = SPACES.flatMap(
  (spaceId, space) =>
    [0, 1, 2, 3].map((index) => ({
      _id: `page:${space * 4 + index}`,
      spaceId,
      status: STATUSES[index % 3],
      ownerId: SUBJECTS[index % 2],
      tags: index % 2 === 0 ? ["a", "b"] : ["b"],
    })),
);

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function world(slow = false) {
  const pause = async () => {
    if (slow) await settle();
  };
  const space = entity("space", {
    load: async (id) => {
      await pause();
      return { _id: id, locked: id === "space:2" };
    },
  });
  const page = space.child("page", {
    load: async (spaceId, id) => {
      await pause();
      return pages.find((doc) => doc._id === id && doc.spaceId === spaceId);
    },
    relations: {
      links: {
        localField: "_id",
        foreignField: "pageId",
        load: (doc) => [{ audience: doc.ownerId === "user:1" ? "all" : "org" }],
      },
    },
    conditions: { owner: { owner: "ownerId" } },
  });
  const spaces = permissions(space, "spaces", {
    read: action(),
    manage: bundle(["read", "pages.manage", "pages.create"]),
  });
  const sheets = permissions(page, "pages", {
    create: action({ on: "parent", input: true }),
    read: action({ fields: "doc" }),
    remove: action({ forbid: ["owner"] }),
    list: list("read"),
    manage: bundle(["list", "remove"]),
  });
  return { space, page, sets: [spaces, sheets] as const };
}

const KEYS = [
  "pages.read",
  "pages.remove",
  "pages.list",
  "pages.manage",
  "spaces.manage",
  "spaces.read",
  "pages.create",
];

function randomWhere(random: Random): Record<string, unknown> {
  return random.pick([
    { status: random.pick(STATUSES) },
    { status: { $in: random.shuffled(STATUSES).slice(0, 2) } },
    { status: { $ne: random.pick(STATUSES) } },
    { tags: random.pick(["a", "b"]) },
    { $or: [{ status: "draft" }, { ownerId: random.pick(SUBJECTS) }] },
    { $and: [{ status: { $in: ["draft", "published"] } }, { tags: "a" }] },
  ]);
}

function randomFields(random: Random): Record<string, true> {
  const count = 1 + random.below(FIELDS.length);
  return Object.fromEntries(
    random
      .shuffled(FIELDS)
      .slice(0, count)
      .map((field) => [field, true] as const),
  );
}

function randomGrant(random: Random, id: string): Grant {
  const key = random.pick(KEYS);
  const spaceId = random.pick([...SPACES, "space:*"]);
  if (key.startsWith("spaces.") || key === "pages.create") {
    return {
      id,
      key,
      on: [spaceId],
      ...(key === "pages.create" &&
        random.chance(0.5) && {
          input: { status: random.pick(STATUSES) },
        }),
    };
  }
  return {
    id,
    key,
    on: [spaceId, random.pick(["page:*", "page:*", random.pick(pages)._id])],
    ...(random.chance(0.6) && { where: randomWhere(random) }),
    ...(random.chance(0.2) && { parents: { space: { locked: false } } }),
    ...(random.chance(0.2) && {
      related: { links: { audience: random.pick(["all", "org"]) } },
    }),
    ...(random.chance(0.2) && { when: ["owner"] }),
    ...(key !== "pages.remove" &&
      random.chance(0.4) && { fields: randomFields(random) }),
  };
}

function narrowed(random: Random, held: Grant, id: string): Grant {
  const deep = (held.on?.length ?? 0) > 1;
  const on = held.on?.map((segment, index) =>
    segment.endsWith("*") && random.chance(0.5)
      ? random.pick(index === 0 ? SPACES : pages.map((doc) => doc._id))
      : segment,
  );
  const extra = randomWhere(random);
  return {
    ...held,
    id,
    on,
    ...(deep &&
      random.chance(0.5) && {
        where: held.where ? { $and: [extra, held.where] } : extra,
      }),
    ...(deep &&
      random.chance(0.2) &&
      held.fields !== undefined && {
        fields: Object.fromEntries(
          Object.entries(held.fields).slice(random.below(2)),
        ),
      }),
  };
}

function loosened(random: Random, held: Grant, id: string): Grant {
  const slack = random.pick([
    "on",
    "where",
    "parents",
    "related",
    "when",
    "fields",
    "input",
  ] as const);
  const { [slack]: _dropped, ...rest } = held;
  const on = held.on?.map((segment) => segment.replace(/:.*/, ":*"));
  return { ...rest, id, on: slack === "on" ? on : held.on };
}

type Rights = ReadonlyMap<string, ReadonlySet<string>>;

async function rightsOf(
  grants: readonly Grant[],
  subject: string,
  providers = [() => grants],
): Promise<Rights> {
  const { sets } = world();
  const system = createSystem({
    permissions: sets,
    providers,
    storage: memory(),
  });
  const ctx = system.context({ subject: { id: subject } });
  const rights = new Map<string, ReadonlySet<string>>();
  const record = (name: string, shown: unknown) =>
    rights.set(name, new Set(Object.keys((shown as object) ?? {})));
  for (const spaceId of SPACES) {
    if (await ctx.ask("spaces.read", spaceId)) record(spaceId, null);
    for (const status of STATUSES) {
      const input = { status };
      if ((await ctx.check("pages.create", spaceId, { input })).ok) {
        record(`create ${spaceId} ${status}`, null);
      }
    }
    for (const doc of pages) {
      const read = await ctx.check("pages.read", spaceId, doc._id);
      if (read.ok) record(`read ${spaceId} ${doc._id}`, read.doc);
      if ((await ctx.check("pages.remove", spaceId, doc._id)).ok) {
        record(`remove ${spaceId} ${doc._id}`, null);
      }
    }
    const scope = await ctx.scope("pages.list", spaceId);
    if (!scope.ok) continue;
    for (const doc of pages.filter((row) => row.spaceId === spaceId)) {
      const joined = [{ audience: doc.ownerId === "user:1" ? "all" : "org" }];
      if (scope.query(doc, () => joined)) {
        record(`list ${spaceId} ${doc._id}`, null);
      }
    }
  }
  return rights;
}

function exceeding(narrow: Rights, wide: Rights): string[] {
  return [...narrow].flatMap(([name, shown]) => {
    const allowed = wide.get(name);
    if (allowed === undefined) return [name];
    return [...shown]
      .filter((field) => !allowed.has(field))
      .map((field) => `${name}.${field}`);
  });
}

test("property: a delegate never gets more than its delegator, along any chain", async () => {
  const { sets } = world();
  const { delegation } = createSystem({ permissions: sets });
  let accepted = 0;
  for (let seed = 1; seed <= 120; seed++) {
    const random = randomOf(seed);
    const first = [0, 1, 2].map((at) => randomGrant(random, `held-${at}`));
    let held = first;
    for (let link = 0; link < 3; link++) {
      const asked = [narrowed, narrowed, loosened, loosened].map((derive, at) =>
        derive(random, random.pick(held), `asked-${link}-${at}`),
      );
      asked.push(randomGrant(random, `asked-${link}-any`));
      const kept = [...delegation.withinEnvelope(held, asked).kept];
      accepted += kept.length;
      for (const subject of SUBJECTS) {
        const excess = exceeding(
          await rightsOf(kept, subject),
          await rightsOf(first, subject),
        );
        assertEquals(excess, [], `seed ${seed}, link ${link}, ${subject}`);
      }
      if (kept.length === 0) break;
      held = kept;
    }
  }
  assert(accepted > 100, `only ${accepted} delegations were accepted`);
});

test("property: grants only add up, in any order and through any provider", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const random = randomOf(1000 + seed);
    const grants = [0, 1, 2, 3].map((at) => randomGrant(random, `g-${at}`));
    const subject = random.pick(SUBJECTS);
    const all = await rightsOf(grants, subject);
    const fewer = await rightsOf(grants.slice(1), subject);
    assertEquals(exceeding(fewer, all), [], `seed ${seed}`);

    const order = random.shuffled(grants);
    const cut = random.below(order.length + 1);
    const spread = await rightsOf([], subject, [
      () => order.slice(cut),
      () => order.slice(0, cut),
    ]);
    assertEquals(spread, all, `seed ${seed}`);
  }
});

test("property: checks sharing a context answer as if each had its own", async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const random = randomOf(2000 + seed);
    const grants = [0, 1, 2].map((at) => randomGrant(random, `g-${at}`));
    const { sets } = world(true);
    const system = createSystem({
      permissions: sets,
      providers: [
        {
          cacheKey: (subject) => subject.id,
          fetch: async () => {
            await settle();
            return grants;
          },
        },
      ],
    });
    const questions = Array.from({ length: 12 }, () => ({
      key: random.pick(["pages.read", "pages.remove"]),
      target: [random.pick(SPACES), random.pick(pages)._id],
    }));
    const context = () =>
      system.context({ subject: { id: SUBJECTS[seed % 2] } });
    const shared = context();
    const together = await Promise.all(
      questions.map(({ key, target }) => shared.ask(key, target)),
    );
    const apart = await Promise.all(
      questions.map(({ key, target }) => context().ask(key, target)),
    );
    assertEquals(together, apart, `seed ${seed}`);
  }
});
