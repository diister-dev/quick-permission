import {
  allOf,
  type Condition,
  describeError,
  holds,
  isCondition,
  isEmpty,
  validateCondition,
} from "../condition/condition.ts";
import { shapeProblem } from "../condition/shape.ts";
import { selectFields, type Visible, widen } from "../declare/fields.ts";
import type { ProviderAccess } from "../declare/grant.ts";
import type { RefConvention } from "../declare/refs.ts";
import {
  type Alternative,
  isUnrestricted,
  type Through,
} from "../storage/plan.ts";
import type { Compiled, Expanded, ValidGrant } from "./compile.ts";
import type { Loader } from "./loader.ts";
import type {
  EntityModel,
  Facts,
  KeyModel,
  RuleContext,
  RuleVerdict,
} from "./model.ts";
import {
  callHook,
  type Hooks,
  type ProviderCache,
  type Providers,
} from "./providers.ts";

export type Request = {
  readonly model: KeyModel;
  readonly ids: readonly string[];
  readonly facts: Facts;
};

export type Decision =
  | { readonly ok: false; readonly reasons: readonly string[] }
  | {
      readonly ok: true;
      readonly grants: readonly string[];
      readonly alternatives: readonly Alternative[];
      readonly open: boolean;
      readonly unlistable: string | undefined;
      readonly lostOnRead: string | null;
      readonly doc?: unknown;
      readonly input?: unknown;
    };

export type Session = {
  readonly loader: Loader;
  readonly cache: ProviderCache;
};

type Shown = { readonly source: unknown; readonly fields: Visible };

type Granted = {
  readonly ok: true;
  readonly alternative: Alternative;
  readonly open: boolean;
  readonly unlistable: string | undefined;
  readonly unfiltered: string | undefined;
  readonly doc?: Shown;
  readonly input?: Shown;
};

type Verdict = Granted | { readonly ok: false; readonly reason: string };

const deny = (reason: string): Verdict => ({ ok: false, reason });

function refused(verdict: RuleVerdict, name: string): string | null {
  if (verdict === true) return null;
  if (verdict === false) return `${name} denied`;
  return verdict.ok === true ? null : (verdict.reason ?? `${name} denied`);
}

function satisfies(doc: unknown, condition: Condition): boolean {
  if (isEmpty(condition)) return true;
  return doc !== null && doc !== undefined && holds(condition, doc);
}

// A wildcard among the ids of a rule: an answer that read it is a guess, and
// may differ once the document is known.
function watched(
  ids: readonly string[],
  refs: RefConvention,
  onRead: () => void,
): readonly string[] {
  const copy = [...ids];
  for (const [index, id] of ids.entries()) {
    if (!refs.isWildcard(id)) continue;
    Object.defineProperty(copy, index, {
      enumerable: true,
      get() {
        onRead();
        return id;
      },
    });
  }
  return copy;
}

const LONGEST_PATTERN = 8000;

function startingWith(prefix: string): string | undefined {
  const literal = prefix
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replaceAll("\0", "\\x00");
  return literal.length > LONGEST_PATTERN ? undefined : `^${literal}`;
}

export function createEvaluator(
  compiled: Compiled,
  providers: Providers,
  hooks: Hooks,
) {
  const { refs } = compiled;

  function matches(
    grant: ValidGrant,
    ids: readonly string[],
    capability: boolean,
  ): boolean {
    if (grant.on.length !== ids.length) return false;
    return grant.on.every((segment, index) =>
      capability
        ? refs.overlaps(segment, ids[index])
        : refs.covers(segment, ids[index]),
    );
  }

  async function judge(
    grant: ValidGrant,
    request: Request,
    session: Session,
  ): Promise<Verdict> {
    const { model, ids, facts } = request;
    const subject = model.subject;
    const context = { ...facts, grant: grant.source };

    const decidable = (step: EntityModel): boolean =>
      ids.length > step.depth &&
      ids.slice(0, step.depth + 1).every((id) => !refs.isWildcard(id));
    const docOf = (step: EntityModel): Promise<unknown> =>
      session.loader.document(step.source, ids.slice(0, step.depth + 1));

    const parts: Condition[] = [];
    const through: Through[] = [];
    let undecided = false;
    let unlistable: string | undefined;
    let unfiltered: string | undefined;

    for (const step of model.path) {
      if (step === subject || !step.stored) continue;
      const condition = grant.slots[step.name];
      if (condition === undefined) continue;
      if (!decidable(step)) {
        undecided = true;
        continue;
      }
      if (!satisfies(await docOf(step), condition)) {
        return deny(`match[${step.name}] mismatch`);
      }
    }

    if (subject !== null) {
      const known = decidable(subject);
      if (subject.verifyExists && known) {
        const doc = await docOf(subject);
        if (doc === null || doc === undefined) {
          return deny(
            `exists[${subject.name}] ${ids[subject.depth]} not found under its parents`,
          );
        }
      }

      const where = subject.stored ? grant.slots[subject.name] : undefined;
      if (where !== undefined) {
        if (!known) parts.push(where);
        else if (!satisfies(await docOf(subject), where)) {
          return deny(`match[${subject.name}] mismatch`);
        }
      }

      if (!known) {
        const pinned = grant.on[subject.depth];
        if (pinned !== undefined && !refs.isWildcard(pinned)) {
          parts.push({ [subject.idField]: pinned });
        } else if (!refs.covers(pinned, subject.wildcard)) {
          const prefix = refs.prefixOf?.(pinned);
          const $regex = prefix === undefined ? prefix : startingWith(prefix);
          if ($regex === undefined) unfiltered = pinned;
          else parts.push({ [subject.idField]: { $regex } });
        }
      }

      for (const relation of subject.relations.values()) {
        const condition = grant.slots[relation.id];
        if (condition === undefined) continue;
        if (!known) {
          through.push({ relation, where: condition });
          continue;
        }
        const doc = await docOf(subject);
        const rows =
          doc === null || doc === undefined
            ? []
            : await session.loader.related(
                relation.source,
                doc,
                ids.slice(0, subject.depth + 1),
              );
        if (!rows.some((row) => holds(condition, row))) {
          return deny(`related[${relation.id}] no joined row matches`);
        }
      }

      for (const name of grant.when) {
        const named = subject.conditions.get(name);
        if (!named) continue;
        if (known) {
          const doc = named.needsDoc ? await docOf(subject) : undefined;
          if (!named.holds(doc, context)) {
            return deny(`condition "${name}" does not hold`);
          }
        } else if (named.rows !== undefined) {
          parts.push(named.rows(facts.subject.id));
        } else if (named.whenUnknown === "allow") {
          unlistable ??= `condition "${name}"`;
        } else {
          return deny(`condition "${name}" cannot be decided without a target`);
        }
      }

      for (const name of model.forbid) {
        const named = subject.conditions.get(name);
        if (!named) continue;
        if (known) {
          const doc = named.needsDoc ? await docOf(subject) : undefined;
          if (named.needsDoc && (doc === null || doc === undefined)) {
            return deny(
              `forbidden when "${name}" holds, and no document tells`,
            );
          }
          if (named.holds(doc, context)) {
            return deny(`forbidden when "${name}" holds`);
          }
        } else if (named.rows !== undefined) {
          parts.push({ $nor: [named.rows(facts.subject.id)] });
        } else {
          unlistable ??= `condition "${name}"`;
        }
      }
    }

    const concrete = ids.every((id) => !refs.isWildcard(id));
    const doc: Shown | undefined =
      model.fields === "doc" && subject !== null && concrete
        ? { source: await docOf(subject), fields: grant.fields ?? "all" }
        : undefined;
    const input: Shown | undefined =
      model.fields === "input" && facts.input !== undefined
        ? { source: facts.input, fields: grant.fields ?? "all" }
        : undefined;

    if (!isEmpty(grant.input)) {
      const { read } = model;
      if (read !== undefined && !compiled.catalogue.get(read)?.input) {
        return deny(`input-match: "${read}" reads no input`);
      }
      if (facts.input === undefined) return deny("input-match: input required");
      if (!holds(grant.input ?? {}, facts.input, "ignored")) {
        return deny("input-match: mismatch");
      }
    }

    if (model.rules.length > 0) {
      let guessed = false;
      const guess = (): void => {
        guessed = true;
      };
      const seen = concrete ? ids : watched(ids, refs, guess);
      const contextOf = (key: string): RuleContext => ({
        ...context,
        ...(key !== model.key && { grant: { ...grant.source, key } }),
        ids: seen,
        key,
        get decidable() {
          if (!concrete) guess();
          return concrete;
        },
        doc: () => {
          if (subject === null || !decidable(subject)) {
            guess();
            return Promise.reject(
              new Error(`"${model.key}" has no document to read here`),
            );
          }
          return docOf(subject);
        },
        parent: (name) => {
          const step = model.path.find((candidate) => candidate.name === name);
          if (!step || !decidable(step)) {
            guess();
            return Promise.reject(
              new Error(`"${model.key}" has no "${name}" to read here`),
            );
          }
          return docOf(step);
        },
      });
      for (const { rule, key } of model.rules) {
        if (rule.when !== undefined && !grant.when.includes(rule.when)) {
          continue;
        }
        const ruleContext = contextOf(key);
        if (rule.perDocument && !concrete) {
          const rows = rule.rows?.(ruleContext);
          if (rows === undefined) {
            unlistable ??= `rule "${rule.name}"`;
          } else if (rows !== null) {
            if (!isCondition(rows) || typeof rows.then === "function") {
              throw new Error(
                `rows of rule "${rule.name}" must return a condition or null`,
              );
            }
            validateCondition(rows);
            const malformed = shapeProblem(rows);
            if (malformed !== null) throw new Error(malformed);
            parts.push(rows);
          }
          continue;
        }
        guessed = false;
        let reason: string | null = null;
        try {
          reason = refused(await rule.check(ruleContext), rule.name);
        } catch (error) {
          if (!guessed) throw error;
        }
        if (guessed) unlistable ??= `rule "${rule.name}"`;
        else if (reason !== null) return deny(reason);
      }
    }

    const alternative: Alternative = {
      ...(parts.length > 0 && { where: allOf(parts) }),
      ...(through.length > 0 && { through }),
    };
    return {
      ok: true,
      alternative,
      open:
        !undecided &&
        unlistable === undefined &&
        unfiltered === undefined &&
        isUnrestricted(alternative) &&
        ids.every(
          (id, index) =>
            index === subject?.depth || refs.covers(grant.on[index], id),
        ),
      unlistable,
      unfiltered,
      ...(doc && { doc }),
      ...(input && { input }),
    };
  }

  function shown(merged: Shown | undefined): unknown {
    if (merged === undefined) return undefined;
    return merged.fields === "all"
      ? merged.source
      : selectFields(merged.source, merged.fields);
  }

  function widened(current: Shown | undefined, addition: Shown): Shown {
    return {
      source: addition.source,
      fields: widen(current?.fields, addition.fields),
    };
  }

  async function decide(request: Request, session: Session): Promise<Decision> {
    const { model, ids, facts } = request;
    const key = model.key;
    const target = model.path.length === 0 ? undefined : ids;
    const capability = ids.some((id) => refs.isWildcard(id));

    const access: ProviderAccess = {
      read: (entity) => {
        const own = ids.slice(0, entity.depth + 1);
        return own.length === entity.depth + 1 &&
          own.every((id) => !refs.isWildcard(id))
          ? session.loader.document(entity.source, own)
          : Promise.resolve(null);
      },
    };
    const outcomes = await providers.consult(
      session.cache,
      facts.subject,
      key,
      target,
      access,
    );
    const failures = outcomes.flatMap((outcome) =>
      outcome.failure === undefined ? [] : [outcome.failure],
    );

    const lists: (readonly Expanded[])[] = [];
    for (const outcome of outcomes) {
      if (outcome.grants.length === 0) continue;
      const list = providers.expansionFor(outcome, key);
      if (list.length > 0) lists.push(list);
    }
    const ordered =
      lists.length === 1
        ? lists[0]
        : lists.flat().sort((a, b) => a.depth - b.depth);
    const matching = ordered
      .map((entry) => entry.grant)
      .filter((grant) => matches(grant, ids, capability));
    if (matching.length === 0) {
      return { ok: false, reasons: ["no matching grant", ...failures] };
    }

    const reasons: string[] = [];
    const grants: string[] = [];
    const alternatives: Alternative[] = [];
    let open = false;
    let unlistable: string | undefined;
    let lostOnRead: string | null = null;
    let doc: Shown | undefined;
    let input: Shown | undefined;
    let granted = false;

    for (const grant of matching) {
      let verdict: Verdict;
      try {
        verdict = await judge(grant, request, session);
      } catch (error) {
        callHook(() =>
          hooks.onError?.({
            source: "rule",
            grantId: grant.id,
            subject: facts.subject,
            key,
            ids: target,
            error,
          }),
        );
        verdict = deny(`rule evaluation failed: ${describeError(error)}`);
      }
      if (!verdict.ok) {
        reasons.push(
          grant.id ? `[${grant.id}] ${verdict.reason}` : verdict.reason,
        );
        continue;
      }
      granted = true;
      if (verdict.unfiltered !== undefined) {
        providers.report({
          grant: grant.source,
          reason: `no list can filter the rows of target "${verdict.unfiltered.slice(0, 80)}"`,
        });
        continue;
      }
      if (grant.id !== undefined) grants.push(grant.id);
      alternatives.push(verdict.alternative);
      open ||= verdict.open;
      unlistable ??= verdict.unlistable;
      if (capability) lostOnRead ??= compiled.lostOnRead(grant);
      if (verdict.doc) doc = widened(doc, verdict.doc);
      if (verdict.input) input = widened(input, verdict.input);
    }

    if (!granted) {
      return {
        ok: false,
        reasons: [
          ...(reasons.length > 0 ? reasons : ["no matching grant"]),
          ...failures,
        ],
      };
    }
    return {
      ok: true,
      grants,
      alternatives,
      open,
      unlistable: open ? undefined : unlistable,
      lostOnRead,
      ...(doc && { doc: shown(doc) }),
      ...(input && { input: shown(input) }),
    };
  }

  return { decide };
}

export type Evaluator = ReturnType<typeof createEvaluator>;
