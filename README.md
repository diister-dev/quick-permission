# @diister/quick-permission

Declarative, type-safe permissions that answer three questions at once: **may
this subject act?**, **on which rows?**, and **which fields come back?**

The same decision serves one document and a list. A check on one document
returns the visible part of that document. A scope on a list returns a query
for your storage that keeps only rows the subject may see, and a projection
that trims each row to its visible fields.

[![npm](https://img.shields.io/npm/v/@diister/quick-permission)](https://www.npmjs.com/package/@diister/quick-permission)
[![JSR](https://jsr.io/badges/@diister/quick-permission)](https://jsr.io/@diister/quick-permission)
[![License](https://img.shields.io/github/license/diister-dev/quick-permission)](LICENSE)

Runs on Bun, Node.js 20.11+ and Deno. No runtime dependencies.

## Installation

```bash
# Bun / npm / pnpm / yarn
bun add @diister/quick-permission

# Deno
deno add jsr:@diister/quick-permission
```

Upgrading from 0.9: read
[docs/migrating-to-0.10.md](https://github.com/diister-dev/quick-permission/blob/develop/docs/migrating-to-0.10.md).

## Five-minute example

A workspace holds documents. Ada may list the published documents of one
workspace, and sees only their id and title.

```ts
import {
  ALL,
  action,
  createSystem,
  entity,
  list,
  memory,
  permissions,
} from "@diister/quick-permission";

type Workspace = { _id: string; name: string };
type Document = { _id: string; workspaceId: string; title: string; status: string };

const workspaceRows = new Map<string, Workspace>([
  ["workspace:w1", { _id: "workspace:w1", name: "Launch" }],
]);
const documentRows: Document[] = [
  { _id: "document:d1", workspaceId: "workspace:w1", title: "Plan", status: "draft" },
  { _id: "document:d2", workspaceId: "workspace:w1", title: "Notes", status: "published" },
];

const workspace = entity("workspace", { load: (id) => workspaceRows.get(id) });
const document = workspace.child("document", {
  load: (workspaceId, id) =>
    documentRows.find((doc) => doc._id === id && doc.workspaceId === workspaceId),
});

const documents = permissions(document, "workspaces.documents", {
  read: action({ fields: "doc" }),
  list: list("read"),
});

const system = createSystem({
  permissions: [documents],
  providers: [
    (subject) =>
      subject.id === "account:ada"
        ? [
            documents.grant("list", {
              id: "ada-published",
              on: ["workspace:w1", ALL],
              where: { status: "published" },
              fields: { _id: true, title: true },
            }),
          ]
        : [],
  ],
  storage: memory(),
});

const ctx = system.context({ subject: { id: "account:ada" } });

console.log(await ctx.check("workspaces.documents.read", "workspace:w1", "document:d2"));
// { ok: true, grants: ["ada-published"], doc: { _id: "document:d2", title: "Notes" } }
console.log((await ctx.check("workspaces.documents.read", "workspace:w1", "document:d1")).ok);
// false

const scope = await ctx.scope("workspaces.documents.list", "workspace:w1");
if (scope.ok) {
  const inWorkspace = documentRows.filter((doc) => doc.workspaceId === "workspace:w1");
  const rows = inWorkspace.filter((doc) => scope.query(doc));
  console.log(await scope.projectAll(rows));
  // [{ _id: "document:d2", title: "Notes" }]
}
```

**Ids are `type:id`, in the database too.** The `_id` above is `"document:d1"`,
not `"d1"` nor an `ObjectId`. With other ids every check refuses, while
`scope.query` cannot tell and shows them. If yours look different, declare
[your convention](https://github.com/diister-dev/quick-permission/blob/develop/docs/guide.md#reference-convention) first.

## A list on MongoDB

The example above filters in memory so that it runs as is. The default adapter
is `mongo()`. Its query is `{ filter }`, for `find`, or `{ stages }`, for
`aggregate`, when a grant follows a relation. Here Ada lists the published
documents, and anyone else those with a public link:

```ts
import {
  ALL,
  action,
  createSystem,
  entity,
  list,
  permissions,
} from "@diister/quick-permission";
import type { Db } from "mongodb";

type Document = { _id: string; workspaceId: string; title: string; status: string };
type Link = { _id: string; documentId: string; audience: string; token: string };

function documentsOf(db: Db) {
  const collection = db.collection<Document>("documents");
  const links = db.collection<Link>("links");

  const workspace = entity("workspace", {});
  const document = workspace.child("document", {
    load: (workspaceId, id) => collection.findOne({ _id: id, workspaceId }),
    relations: {
      links: {
        localField: "_id",
        foreignField: "documentId",
        foreignCollection: "links",
        load: (doc) => links.find({ documentId: doc._id }).toArray(),
      },
    },
  });
  const documents = permissions(document, "workspaces.documents", {
    read: action({ fields: "doc" }),
    list: list("read"),
  });
  const system = createSystem({
    permissions: [documents],
    providers: [
      (subject) => [
        subject.id === "account:ada"
          ? documents.grant("list", { on: [ALL, ALL], where: { status: "published" } })
          : documents.grant("list", { on: [ALL, ALL], related: { links: { audience: "public" } } }),
      ],
    ],
  });

  return async function listDocuments(accountId: string, workspaceId: string) {
    const ctx = system.context({ subject: { id: accountId } });
    const scope = await ctx.scope("workspaces.documents.list", workspaceId);
    if (!scope.ok) return [];

    const mine = { workspaceId };
    const { query } = scope;
    const rows =
      "filter" in query
        ? await collection.find({ $and: [mine, query.filter] }).toArray()
        : await collection.aggregate<Document>([{ $match: mine }, ...query.stages]).toArray();
    return scope.projectAll(rows);
  };
}
```

- **Your own filter is needed:** the query says what the grants allow, not which
  workspace the page shows.
- **Combine the two with `$and`.** A spread, `{ ...mine, ...theirs }`, keeps only
  one of two conditions on the same field, and shows another workspace's rows.
- **Return what `projectAll` gives.** The rows of `find` and `aggregate` are
  whole documents: only `projectAll` leaves out the fields a grant hides.
- **Run every stage, in order.** The last ones make the list exact, and take the
  joined links, with their tokens, off the rows.

## The pieces

| Piece | What it says |
| --- | --- |
| [Entity](https://github.com/diister-dev/quick-permission/blob/develop/docs/guide.md#entities) | how to load one kind of document, what it is joined to, who owns it |
| [Permission key](https://github.com/diister-dev/quick-permission/blob/develop/docs/guide.md#permission-keys) | an `action`, a `list`, or a `bundle` of keys, declared on an entity |
| [Grant](https://github.com/diister-dev/quick-permission/blob/develop/docs/guide.md#grants) | one key given to a subject: on which target, under which conditions, with which fields |
| [Provider](https://github.com/diister-dev/quick-permission/blob/develop/docs/guide.md#providers) | returns the grants of a subject |
| [Context](https://github.com/diister-dev/quick-permission/blob/develop/docs/guide.md#checking) | one subject for one request: `check`, `could`, `reach`, `scope`, `ask` |
| [Condition](https://github.com/diister-dev/quick-permission/blob/develop/docs/guide.md#conditions) | a plain object in the MongoDB query language, run in memory by a check and by the database for a list |
| [Storage adapter](https://github.com/diister-dev/quick-permission/blob/develop/docs/guide.md#storage-adapters) | turns a scope into a query: `mongo()`, `memory()`, or your own |
| [Boundary](https://github.com/diister-dev/quick-permission/blob/develop/docs/guide.md#delegation-and-boundaries) | who may hand out which grant, and inside which organisation |
| [Custom rule](https://github.com/diister-dev/quick-permission/blob/develop/docs/guide.md#custom-rules) | a check the declaration cannot express |

A context answers five questions:

| Method | Answers |
| --- | --- |
| `check(key, ...ids)` | may the subject act on this document? |
| `could(key, ...ids)` | is there at least one document the subject may act on? |
| `reach(key, ...ids)` | `"all"`, `"some"` or `"none"` of the documents |
| `scope(key, ...parentIds)` | which rows of the list may the subject see? |
| `ask(key, target)` | `check` for a key known only at run time, as a boolean |

## What it guarantees

- **Deny by default.** Without a grant that passes, the answer is no. A
  provider or a loader that throws never grants a right.
- **A list may show less than a check allows, never more**, on ids that follow
  the convention. When a grant or a rule cannot become a query, `scope` refuses
  the key and says why.
- **An invalid grant is dropped and reported**, never read in part.
- **Fields are an allow-list**, for `check`, `project` and `projectAll`: they
  leave out a field that is not granted. The rows of `scope.query` come from
  your database whole, and a grant without `fields` shows every field.

The guide names
[the test behind each guarantee](https://github.com/diister-dev/quick-permission/blob/develop/docs/guide.md#guarantees).

## What stays your job

- Never put a `$and` of your own beside a spread of `query.filter`: an object holds
  one `$and`, so the last one written drops the other, and the permission may be
  the one lost. Write `{ $and: [mine, query.filter] }`.
- `scope.query` does not select the children of the parents you named: join
  `{ workspaceId }` to it with `$and`.
- A list reads the collection, a check reads `load`. If `load` hides a stored
  row, such as a soft-deleted one, put the same condition in your own query.
- A check trusts the joined rows the `load` of a relation returns.

The others are in
[the known limits](https://github.com/diister-dev/quick-permission/blob/develop/docs/guide.md#known-limits).

## Documentation

- [The guide](https://github.com/diister-dev/quick-permission/blob/develop/docs/guide.md): every piece, with examples that share one domain.
- [Migrating from 0.9 to 0.10](https://github.com/diister-dev/quick-permission/blob/develop/docs/migrating-to-0.10.md).
- [RFC of the 0.10 API](https://github.com/diister-dev/quick-permission/blob/develop/docs/rfc-0.10-api.md): why it has this shape.

## License

MIT, see [LICENSE](LICENSE).
