import { deepEqual } from "../condition.ts";
import type { Condition } from "../grant.ts";

export type RelationInfo = {
  readonly id: string;
  readonly localField: string;
  readonly foreignField: string;
  readonly collection?: string;
  readonly only?: Condition;
  readonly via?: RelationInfo;
};

export type Through = {
  readonly relation: RelationInfo;
  readonly where: Condition;
};

export type Alternative = {
  readonly where?: Condition;
  readonly through?: readonly Through[];
};

export type Plan = { readonly alternatives: readonly Alternative[] };

export interface StorageAdapter<TQuery> {
  readonly name: string;
  compile(plan: Plan): TQuery;
}

export const EVERYTHING: Plan = { alternatives: [{}] };

function isEmpty(condition: Condition | undefined): boolean {
  return condition === undefined || Object.keys(condition).length === 0;
}

export function isUnrestricted(alternative: Alternative): boolean {
  return (
    isEmpty(alternative.where) &&
    (alternative.through === undefined || alternative.through.length === 0)
  );
}

function sameAlternative(a: Alternative, b: Alternative): boolean {
  const left = a.through ?? [];
  const right = b.through ?? [];
  return (
    deepEqual(a.where, b.where) &&
    left.length === right.length &&
    left.every(
      (step, index) =>
        step.relation.id === right[index].relation.id &&
        deepEqual(step.where, right[index].where),
    )
  );
}

function signatureOf(value: unknown): string {
  if (typeof value === "string") return `${value.length}"${value}`;
  if (typeof value === "bigint") return `${value}n`;
  if (value === null || typeof value !== "object") return String(value);
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    if (Array.isArray(value)) return `[${value.map(signatureOf).join()}]`;
    if (value instanceof Date) return `date ${value.getTime()}`;
    if (value instanceof RegExp) return `pattern ${value}`;
    if ("toHexString" in value && typeof value.toHexString === "function") {
      return `id ${value.toHexString()}`;
    }
  }
  let fields = "";
  const record = value as Readonly<Record<string, unknown>>;
  for (const field of Object.keys(record)) {
    fields += `${field.length}"${field}:${signatureOf(record[field])},`;
  }
  return `{${fields}}`;
}

function alternativeKey({ where, through }: Alternative): string {
  if (through === undefined) return signatureOf(where);
  const steps = through.map((step) => [step.relation.id, step.where]);
  return signatureOf([where, ...steps]);
}

export function planOf(alternatives: readonly Alternative[]): Plan {
  if (alternatives.some(isUnrestricted)) return EVERYTHING;
  const alike = new Map<string, Alternative[]>();
  const distinct: Alternative[] = [];
  for (const alternative of alternatives) {
    const signature = alternativeKey(alternative);
    const known = alike.get(signature);
    if (known?.some((other) => sameAlternative(other, alternative))) continue;
    if (known) known.push(alternative);
    else alike.set(signature, [alternative]);
    distinct.push(alternative);
  }
  return { alternatives: distinct };
}

export function relationsOf(plan: Plan): readonly RelationInfo[] {
  const ordered: RelationInfo[] = [];
  const known = new Set<string>();
  const visit = (relation: RelationInfo, trail: readonly string[]): void => {
    if (known.has(relation.id)) return;
    if (trail.includes(relation.id)) {
      throw new Error(
        `Relation cycle: ${[...trail, relation.id].join(" -> ")}`,
      );
    }
    if (relation.via) visit(relation.via, [...trail, relation.id]);
    known.add(relation.id);
    ordered.push(relation);
  };
  for (const alternative of plan.alternatives) {
    for (const step of alternative.through ?? []) visit(step.relation, []);
  }
  return ordered;
}
