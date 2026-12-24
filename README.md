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

The example uses the in-memory adapter so that it runs as is. The default
adapter is `mongo()`. Its query is a `{ filter }` for `find`, or, when a grant
follows a relation, `{ stages }` for `aggregate`:

```ts
const onMongo = createSystem({
  permissions: [documents],
  providers: [
    () => [
      documents.grant("list", {
        on: ["workspace:w1", ALL],
        where: { status: "published" },
      }),
    ],
  ],
});
const listed = await onMongo
  .context({ subject: { id: "account:ada" } })
  .scope("workspaces.documents.list", "workspace:w1");
console.log(listed.ok && listed.query);
// { filter: { status: "published" } }
```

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
- **A list may show less than a check allows, never more.** When a query cannot
  tell a row a check would refuse, `scope` refuses the key and says why.
- **An invalid grant is dropped and reported**, never read in part.
- **Fields are an allow-list.** A field that is not granted is never returned.

The guide names
[the test behind each guarantee](https://github.com/diister-dev/quick-permission/blob/develop/docs/guide.md#guarantees).

## What stays your job

- `scope.query` does not select the children of the parents you named: add
  `{ workspaceId }` to your own query.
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
