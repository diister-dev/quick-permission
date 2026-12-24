# Working on quick-permission

`quick-permission` is a TypeScript permission library: entities, permission keys declared on them, grants with one shape, list filters pushed to the storage, field allow-lists and delegation boundaries. The public surface is `library/mod.ts`; `README.md` introduces it, `docs/guide.md` documents it and `docs/rfc-0.10-api.md` records why it has this shape.

## Layout

```
library/
  mod.ts            public exports, nothing else
  system.ts         createSystem, compilePermissions, the context
  declare/          what an application writes
    entity.ts       entities, relations, named conditions, ownership
    permissions.ts  action, list, bundle, sets, grant building
    grant.ts        the grant shape and the provider types
    fields.ts       field selections
    refs.ts         reference convention
    rule.ts         custom rules
  condition/        the condition language
    condition.ts    checking, combining and implying conditions
    shape.ts        what the database could not read
    matcher.ts      what a condition means on a document
    bson.ts         how MongoDB compares two values
  engine/           what decides
    compile.ts      catalogue validation, grant admission, bundle expansion
    evaluate.ts     one grant judged, the grants of a subject united
    providers.ts    consulting the providers
    loader.ts       one load per document
    delegation.ts   coverage, boundary, envelope
    model.ts        the types they share
  storage/          plan, mongo, memory
  test/             one file per behaviour, run by bun, node and deno
```

## Rules

- Strict TypeScript, no `any` outside a commented lint exception, `satisfies` before `as`.
- English for code, comments and documentation. Comments state a constraint the code cannot express; they do not narrate.
- Nothing under `engine/` imports a storage adapter.
- A behaviour change comes with its test, and with its line in `docs/guide.md` when a caller can observe it.
- The library is judged on its own: no test and no example depends on an application.

## Checks

From `library/`: `bun run check`, `bun run lint`, `bun run fmt:check`, `bun test`, `bun run build`. The suite also runs under `node --test "test/*_test.ts"` and `deno test -A --no-check test/`. `test/relations_mongo_test.ts` needs a MongoDB on `localhost:27017`.

## Releasing

Set the version in `library/package.json` and `library/jsr.json`, then push the tag `v<version>`. The publish workflow refuses a tag that does not match the manifest, stages the npm release for a maintainer to approve, and publishes to JSR.
