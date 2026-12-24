import type { MongoFilter, MongoQuery, MongoStage } from "../mod.ts";
import { assert } from "./+assert.ts";

export function filterOf(query: MongoQuery): MongoFilter {
  assert("filter" in query, "expected a filter");
  return query.filter;
}

export function stagesOf(query: MongoQuery): readonly MongoStage[] {
  assert("stages" in query, "expected stages");
  return query.stages;
}
