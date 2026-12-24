import type { MongoFilter, MongoQuery, MongoStage } from "../mod.ts";
import { assert, assertEquals } from "./+assert.ts";

/** What the filter says, out of the `$and` that holds it. */
export function filterOf(query: MongoQuery): MongoFilter {
  assert("filter" in query, "expected a filter");
  const { filter } = query;
  if (Object.keys(filter).length === 0) return filter;
  assertEquals(Object.keys(filter), ["$and"], "one $and holds the filter");
  const parts = filter.$and as readonly MongoFilter[];
  return parts.length === 1 ? parts[0] : filter;
}

export function unsealed(query: MongoQuery): MongoQuery {
  return "filter" in query ? { filter: filterOf(query) } : query;
}

/** The stages that filter, without the last one, which removes what they joined. */
export function stagesOf(query: MongoQuery): readonly MongoStage[] {
  assert("stages" in query, "expected stages");
  const filtering = query.stages.slice(0, -1);
  const joined = filtering.flatMap(({ $lookup }) =>
    $lookup === undefined ? [] : [($lookup as { as: string }).as],
  );
  assertEquals(query.stages.at(-1), { $unset: joined });
  return filtering;
}
