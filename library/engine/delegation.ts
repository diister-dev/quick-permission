import {
  type Compiled,
  MAX_EXPANSION_DEPTH,
  type ValidGrant,
} from "./compile.ts";
import {
  type Condition,
  conjunction,
  deepEqual,
  implies,
} from "../condition/condition.ts";
import { fieldsWithin } from "../declare/fields.ts";
import type { Grant } from "../declare/grant.ts";
import type { RefConvention } from "../declare/refs.ts";
import type { EntityModel, KeyModel } from "./model.ts";

export type BoundaryAnchor =
  | {
      readonly kind: "path";
      readonly entity: EntityModel;
      readonly path: readonly string[];
    }
  | {
      readonly kind: "condition";
      readonly entity: EntityModel;
      readonly slot: string;
      readonly where: Condition;
    };

export type RefusalCode =
  | "invalid"
  | "reserved"
  | "outside-boundary"
  | "not-held";

export type DelegationRefusal = {
  readonly grant: Grant;
  readonly code: RefusalCode;
  readonly reason: string;
};

export type ReservedKeys = (key: string) => boolean;

export type DelegationOptions = {
  readonly within?: Boundary;
  readonly reserved?: ReservedKeys;
};

export type Judged<G extends Grant> = {
  readonly kept: readonly G[];
  readonly dropped: readonly DelegationRefusal[];
};

export interface Boundary {
  readonly entity: EntityModel;
  readonly path: readonly string[];
  readonly anchors: readonly BoundaryAnchor[];
  keys(): readonly string[];
  bind(grant: Grant): Grant;
  refusal(
    held: readonly Grant[],
    asked: Grant,
    options?: { readonly reserved?: ReservedKeys },
  ): DelegationRefusal | null;
  within<G extends Grant>(
    envelope: readonly Grant[],
    grants: readonly G[],
    options?: { readonly reserved?: ReservedKeys },
  ): Judged<G>;
}

export interface Delegation {
  covers(held: Grant, asked: Grant): boolean;
  refusal(
    held: readonly Grant[],
    asked: Grant,
    options?: DelegationOptions,
  ): DelegationRefusal | null;
  withinEnvelope<G extends Grant>(
    envelope: readonly Grant[],
    grants: readonly G[],
    options?: DelegationOptions,
  ): Judged<G>;
  boundary(entity: EntityModel, ...path: string[]): Boundary;
}

export type DelegationEngine = {
  readonly delegation: Delegation;
  judgeAgainst(
    held: readonly ValidGrant[],
    asked: Grant,
    options: DelegationOptions,
  ): DelegationRefusal | null;
};

type Reached = {
  readonly grants: readonly ValidGrant[];
  readonly problem: string | undefined;
};

type Verdict = Omit<DelegationRefusal, "grant">;

function sameEntity(a: EntityModel, b: EntityModel): boolean {
  return a.name === b.name && a.refType === b.refType && a.depth === b.depth;
}

function startsAt(model: KeyModel, root: EntityModel): boolean {
  return (
    root.lineage.length > 0 &&
    root.lineage.every((step, index) => {
      const at = model.path[index];
      return at !== undefined && sameEntity(at, step);
    })
  );
}

function targetCovers(
  held: ValidGrant,
  asked: ValidGrant,
  refs: RefConvention,
): boolean {
  if (held.on.length !== asked.on.length) return false;
  for (let index = 0; index < held.on.length; index++) {
    if (!refs.covers(held.on[index], asked.on[index])) return false;
  }
  return true;
}

function restrictionsCover(held: ValidGrant, asked: ValidGrant): boolean {
  for (const [slot, condition] of Object.entries(held.slots)) {
    if (!implies(asked.slots[slot], condition)) return false;
  }
  if (!implies(asked.input, held.input, "ignored")) return false;
  if (held.payload !== undefined && !deepEqual(asked.payload, held.payload)) {
    return false;
  }
  if (!held.when.every((name) => asked.when.includes(name))) return false;
  if (held.fields === undefined) return true;
  return asked.fields !== undefined && fieldsWithin(asked.fields, held.fields);
}

type Held = ReadonlyMap<string, readonly ValidGrant[]>;

function byKey(grants: readonly ValidGrant[]): Held {
  const held = new Map<string, ValidGrant[]>();
  for (const grant of grants) {
    const same = held.get(grant.key.key);
    if (same) same.push(grant);
    else held.set(grant.key.key, [grant]);
  }
  return held;
}

function coveredBy(
  held: Held,
  asked: ValidGrant,
  refs: RefConvention,
): boolean {
  const same = held.get(asked.key.key) ?? [];
  return same.some(
    (candidate) =>
      targetCovers(candidate, asked, refs) &&
      restrictionsCover(candidate, asked),
  );
}

function readable(model: KeyModel, slot: string): boolean {
  const subject = model.subject;
  if (model.parents.has(slot)) return true;
  if (subject === null) return false;
  if (subject.stored && subject.name === slot) return true;
  for (const relation of subject.relations.values()) {
    if (relation.id === slot) return true;
  }
  return false;
}

function applies(model: KeyModel, anchor: BoundaryAnchor): boolean {
  return anchor.kind === "path"
    ? startsAt(model, anchor.entity)
    : readable(model, anchor.slot);
}

function anchored(grant: ValidGrant, anchor: BoundaryAnchor): boolean {
  if (!applies(grant.key, anchor)) return false;
  if (anchor.kind === "path") {
    return anchor.path.every((id, index) => grant.on[index] === id);
  }
  return implies(grant.slots[anchor.slot], anchor.where);
}

function boundTo(
  grant: ValidGrant,
  anchors: readonly BoundaryAnchor[],
  refs: RefConvention,
): ValidGrant {
  const anchor = anchors.find((candidate) => applies(grant.key, candidate));
  if (!anchor) return grant;
  if (anchor.kind === "condition") {
    return {
      ...grant,
      slots: {
        ...grant.slots,
        [anchor.slot]: conjunction(anchor.where, grant.slots[anchor.slot]),
      },
    };
  }
  const free =
    grant.on.length >= anchor.path.length &&
    anchor.path.every(
      (id, index) => grant.on[index] === id || refs.isWildcard(grant.on[index]),
    );
  if (!free) return grant;
  return {
    ...grant,
    on: [...anchor.path, ...grant.on.slice(anchor.path.length)],
  };
}

function anchorsOf(
  compiled: Compiled,
  entity: EntityModel,
  path: readonly string[],
): readonly BoundaryAnchor[] {
  const { refs } = compiled;
  const concrete =
    path.length === entity.lineage.length &&
    path.length > 0 &&
    path.every(
      (id, index) =>
        typeof id === "string" &&
        !refs.isWildcard(id) &&
        refs.isOfType(id, entity.lineage[index].refType),
    );
  if (!concrete) {
    throw new Error(
      `boundary(${entity.name}): expected ${entity.lineage.length} concrete references, got ${JSON.stringify(path)}`,
    );
  }
  const owner = path[path.length - 1];
  const anchors: BoundaryAnchor[] = [{ kind: "path", entity, path }];
  const seen = new Set<string>();
  for (const model of compiled.catalogue.values()) {
    for (const step of model.path) {
      for (const ownership of step.ownerships) {
        if (!sameEntity(ownership.to, entity)) continue;
        const signature = `${step.name}|${ownership.slot}`;
        if (seen.has(signature)) continue;
        seen.add(signature);
        anchors.push({
          kind: "condition",
          entity: step,
          slot: ownership.slot,
          where: ownership.where(owner),
        });
      }
    }
  }
  return anchors;
}

export function createDelegation(compiled: Compiled): DelegationEngine {
  const { refs } = compiled;

  // Below a bundle without expand, a key gets the same grant by every path.
  function reachOf(asked: ValidGrant): Reached {
    const grants = [asked];
    const depths = [0];
    const visited = [new Set<string>()];
    for (let head = 0; head < grants.length; head++) {
      const grant = grants[head];
      if (grant.key.kind === "action") continue;
      if (depths[head] >= MAX_EXPANSION_DEPTH) {
        const problem = `"${grant.key.key}" expands deeper than ${MAX_EXPANSION_DEPTH} levels`;
        return { grants, problem };
      }
      let problem: string | undefined;
      const known = visited[head];
      const custom = grant.key.expand !== undefined;
      const children = compiled.children(
        grant,
        (rejection) => {
          if ("error" in rejection) problem = rejection.reason;
        },
        custom ? undefined : (key) => !known.has(key),
      );
      if (problem !== undefined) return { grants, problem };
      for (const child of children) {
        grants.push(child);
        depths.push(depths[head] + 1);
        visited.push(custom ? new Set() : known);
        if (!custom) known.add(child.key.key);
      }
    }
    return { grants, problem: undefined };
  }

  function verdictOf(
    held: Held,
    asked: ValidGrant,
    options: DelegationOptions,
  ): Verdict | null {
    const key = asked.key.key;
    const { reserved, within } = options;
    const { grants, problem } =
      reserved || within || compiled.expandsFreely(key)
        ? reachOf(asked)
        : { grants: [asked], problem: undefined };
    const kept = grants.find((grant) => reserved?.(grant.key.key) === true);
    if (kept !== undefined) {
      const reason =
        kept === asked
          ? `"${key}" cannot be delegated`
          : `"${key}" includes "${kept.key.key}", which cannot be delegated`;
      return { code: "reserved", reason };
    }
    if (within) {
      const outside = grants.find(
        (grant) => !within.anchors.some((anchor) => anchored(grant, anchor)),
      );
      if (outside !== undefined) {
        const reason = `"${outside.key.key}" is not bound to the boundary`;
        return { code: "outside-boundary", reason };
      }
    }
    if (problem !== undefined) {
      const code = within ? "outside-boundary" : "not-held";
      return { code, reason: problem };
    }
    const custom = grants.some((grant) => grant.key.expand !== undefined);
    const handedOut = custom ? grants : [asked];
    if (!handedOut.every((grant) => coveredBy(held, grant, refs))) {
      return {
        code: "not-held",
        reason: `"${key}" exceeds what the delegator holds`,
      };
    }
    return null;
  }

  function judge(
    held: Held,
    asked: Grant,
    options: DelegationOptions,
  ): DelegationRefusal | null {
    const admission = compiled.admit(asked);
    if (!admission.ok) {
      return { grant: asked, code: "invalid", reason: admission.problem };
    }
    const verdict = verdictOf(held, admission.grant, options);
    return verdict === null ? null : { grant: asked, ...verdict };
  }

  const judgeAgainst: DelegationEngine["judgeAgainst"] = (
    held,
    asked,
    options,
  ) => judge(byKey(held), asked, options);

  function expandedOf(grants: readonly Grant[]): readonly ValidGrant[] {
    const valid: ValidGrant[] = [];
    for (const grant of grants) {
      const admission = compiled.admit(grant);
      if (admission.ok) valid.push(admission.grant);
    }
    return compiled.expand(valid).map((entry) => entry.grant);
  }

  function judgeAll<G extends Grant>(
    envelope: readonly Grant[],
    grants: readonly G[],
    options: DelegationOptions,
  ): Judged<G> {
    const held = byKey(expandedOf(envelope));
    const kept: G[] = [];
    const dropped: DelegationRefusal[] = [];
    for (const grant of grants) {
      const refusal = judge(held, grant, options);
      if (refusal === null) kept.push(grant);
      else dropped.push(refusal);
    }
    return { kept, dropped };
  }

  const delegation: Delegation = {
    covers(held, asked) {
      const refusal = judgeAgainst(expandedOf([held]), asked, {});
      return refusal === null;
    },
    refusal: (held, asked, options = {}) =>
      judgeAgainst(expandedOf(held), asked, options),
    withinEnvelope: (envelope, grants, options = {}) =>
      judgeAll(envelope, grants, options),
    boundary(entity, ...path) {
      const anchors = anchorsOf(compiled, entity, path);
      const boundary: Boundary = {
        entity,
        path,
        anchors,
        keys: () =>
          [...compiled.catalogue.values()]
            .filter((model) => anchors.some((anchor) => applies(model, anchor)))
            .map((model) => model.key),
        bind(grant) {
          const admission = compiled.admit(grant);
          if (!admission.ok) return grant;
          const bound = boundTo(admission.grant, anchors, refs);
          return bound === admission.grant ? grant : compiled.publish(bound);
        },
        refusal: (held, asked, options = {}) =>
          judgeAgainst(expandedOf(held), asked, {
            ...options,
            within: boundary,
          }),
        within: (envelope, grants, options = {}) =>
          judgeAll(envelope, grants, { ...options, within: boundary }),
      };
      return boundary;
    },
  };

  return { delegation, judgeAgainst };
}
