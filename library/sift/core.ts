// Vendored from sift.js (https://github.com/crcn/sift.js) — MIT licensed.
// `$where` operator removed (security: arbitrary code execution).
//
// Deviates from upstream in one mechanical way: constructor parameter
// properties are written out as explicit fields. Node's type stripping cannot
// erase that syntax, so upstream's form made this file unloadable as raw
// TypeScript there — and the suite runs on Node to cover a second engine.

import {
  comparable,
  type Comparator,
  equals,
  isArray,
  isVanillaObject,
  type Key,
} from "./utils.ts";

export interface Operation<TItem> {
  readonly keep: boolean;
  readonly done: boolean;
  propop: boolean;
  reset(): void;
  next(
    item: TItem,
    key?: Key,
    owner?: unknown,
    element?: boolean,
  ): void;
}

export type Tester = (
  item: unknown,
  key?: Key,
  owner?: unknown,
  element?: boolean,
) => boolean;

export interface NamedOperation {
  name: string;
}

export type OperationCreator<TItem> = (
  params: unknown,
  parentQuery: unknown,
  options: Options,
  name: string,
) => Operation<TItem>;

export type BasicValueQuery<TValue> = {
  $eq?: TValue;
  $ne?: TValue;
  $lt?: TValue;
  $gt?: TValue;
  $lte?: TValue;
  $gte?: TValue;
  $in?: TValue[];
  $nin?: TValue[];
  $all?: TValue[];
  $mod?: [number, number];
  $exists?: boolean;
  $regex?: string | RegExp;
  $size?: number;
  $options?: "i" | "g" | "m" | "u";
  // deno-lint-ignore ban-types
  $type?: Function;
  $not?: NestedQuery<TValue>;
  $or?: NestedQuery<TValue>[];
  $nor?: NestedQuery<TValue>[];
  $and?: NestedQuery<TValue>[];
};

export type ArrayValueQuery<TValue> = {
  $elemMatch?: Query<TValue>;
} & BasicValueQuery<TValue>;

type Unpacked<T> = T extends (infer U)[] ? U : T;

export type ValueQuery<TValue> =
  TValue extends Array<unknown>
    ? ArrayValueQuery<Unpacked<TValue>>
    : BasicValueQuery<TValue>;

type NotObject = string | number | Date | boolean | Array<unknown>;
export type ShapeQuery<TItemSchema> = TItemSchema extends NotObject
  ? // deno-lint-ignore ban-types
    {}
  : { [k in keyof TItemSchema]?: TItemSchema[k] | ValueQuery<TItemSchema[k]> };

export type NestedQuery<TItemSchema> = ValueQuery<TItemSchema> &
  ShapeQuery<TItemSchema>;

export type Query<TItemSchema> =
  | TItemSchema
  | RegExp
  | NestedQuery<TItemSchema>;

export type QueryOperators<TValue = unknown> = keyof ValueQuery<TValue>;

const ARRAY_INDEX = /^(0|[1-9]\d*)$/;

const fieldOf = (item: object, key: string): unknown =>
  key in Object.prototype && !Object.hasOwn(item, key)
    ? undefined
    : (item as Record<string, unknown>)[key];

export const isScalar = (value: unknown): boolean =>
  value === null ||
  typeof value !== "object" ||
  value instanceof Date ||
  value instanceof RegExp ||
  ArrayBuffer.isView(value) ||
  "_bsontype" in value;

// Walks the values a key path names, as MongoDB does: a path goes through the
// subdocuments of an array, never through its scalars or its inner arrays, and
// a condition is tried on each element of a final array, then on the array.
// `element` marks a value taken out of an array, which is tried as it is: one
// element of a final array has a numeric key, one named by its index a string.
const walkKeyPathValues = (
  item: unknown,
  keyPath: Key[],
  next: Tester,
  depth: number,
  key: Key | undefined,
  owner: unknown,
  element: boolean,
): boolean => {
  if (depth === keyPath.length) {
    if (!element && isArray(item)) {
      for (let i = 0, { length } = item; i < length; i++) {
        if (!next(item[i], i, item, true)) return false;
      }
    }
    return next(item, key, owner, element);
  }
  const currentKey = String(keyPath[depth]);
  if (!element && isArray(item)) {
    if (ARRAY_INDEX.test(currentKey) && Object.hasOwn(item, currentKey)) {
      const at = item[Number(currentKey)];
      const last = depth + 1 === keyPath.length;
      if (
        (last || !isScalar(at)) &&
        !walkKeyPathValues(at, keyPath, next, depth + 1, currentKey, item, last)
      ) {
        return false;
      }
    }
    for (let i = 0, { length } = item; i < length; i++) {
      const child = item[i];
      if (isScalar(child) || isArray(child)) continue;
      if (!walkKeyPathValues(child, keyPath, next, depth, i, item, false)) {
        return false;
      }
    }
    return true;
  }
  if (isScalar(item) || (isArray(item) && !ARRAY_INDEX.test(currentKey))) {
    return next(undefined, currentKey, undefined, false);
  }
  return walkKeyPathValues(
    fieldOf(item as object, currentKey),
    keyPath,
    next,
    depth + 1,
    currentKey,
    item,
    false,
  );
};

export abstract class BaseOperation<TParams, TItem = unknown>
  implements Operation<TItem>
{
  keep = false;
  done = false;
  abstract propop: boolean;
  readonly params: TParams;
  readonly owneryQuery: unknown;
  readonly options: Options;
  readonly name?: string;
  // Fields are assigned manually (not via parameter properties) so they're
  // available inside init(), which runs from this constructor before subclass
  // field initializers fire under TS's `useDefineForClassFields` semantics.
  constructor(
    params: TParams,
    owneryQuery: unknown,
    options: Options,
    name?: string,
  ) {
    this.params = params;
    this.owneryQuery = owneryQuery;
    this.options = options;
    this.name = name;
    this.init();
  }
  protected init(): void {}
  reset(): void {
    this.done = false;
    this.keep = false;
  }
  abstract next(
    item: TItem,
    key?: Key,
    parent?: unknown,
    element?: boolean,
  ): void;
}

abstract class GroupOperation extends BaseOperation<unknown> {
  public readonly children: Operation<unknown>[];

  constructor(
    params: unknown,
    owneryQuery: unknown,
    options: Options,
    children: Operation<unknown>[],
  ) {
    super(params, owneryQuery, options);
    this.children = children;
  }

  override reset(): void {
    this.done = false;
    this.keep = this.children.length > 0;
    for (let i = 0, { length } = this.children; i < length; i++) {
      this.children[i].reset();
      if (!this.children[i].keep) this.keep = false;
    }
  }

  abstract override next(
    item: unknown,
    key?: Key,
    owner?: unknown,
    element?: boolean,
  ): void;

  protected childrenNext(
    item: unknown,
    key: Key | undefined,
    owner: unknown,
    element: boolean,
  ): void {
    let done = true;
    let keep = true;
    for (let i = 0, { length } = this.children; i < length; i++) {
      const childOperation = this.children[i];
      if (!childOperation.done) {
        childOperation.next(item, key, owner, element);
      }
      if (!childOperation.keep) {
        keep = false;
      }
      if (childOperation.done) {
        if (!childOperation.keep) {
          break;
        }
      } else {
        done = false;
      }
    }
    this.done = done;
    this.keep = keep;
  }
}

export abstract class NamedGroupOperation
  extends GroupOperation
  implements NamedOperation
{
  abstract override propop: boolean;
  override readonly name: string;

  constructor(
    params: unknown,
    owneryQuery: unknown,
    options: Options,
    children: Operation<unknown>[],
    name: string,
  ) {
    super(params, owneryQuery, options, children);
    this.name = name;
  }
}

export class QueryOperation<TItem> extends GroupOperation {
  readonly propop = true;

  override next(
    item: TItem,
    key?: Key,
    parent?: unknown,
    element?: boolean,
  ): void {
    this.childrenNext(item, key, parent, element ?? false);
  }
}

export class NestedOperation extends GroupOperation {
  readonly propop = true;
  readonly keyPath: Key[];

  constructor(
    keyPath: Key[],
    params: unknown,
    owneryQuery: unknown,
    options: Options,
    children: Operation<unknown>[],
  ) {
    super(params, owneryQuery, options, children);
    this.keyPath = keyPath;
  }

  override next(
    item: unknown,
    key?: Key,
    parent?: unknown,
    element?: boolean,
  ): void {
    walkKeyPathValues(
      item,
      this.keyPath,
      this._nextNestedValue,
      0,
      key,
      parent,
      element ?? false,
    );
  }

  private _nextNestedValue = (
    value: unknown,
    key: Key | undefined,
    owner: unknown,
    element: boolean | undefined,
  ): boolean => {
    this.childrenNext(value, key, owner, element ?? false);
    return !this.done;
  };
}

export const createTester = (a: unknown, compare: Comparator): Tester => {
  if (a instanceof Function) {
    return a as Tester;
  }
  if (a instanceof RegExp) {
    return (b: unknown) => {
      const result = typeof b === "string" && a.test(b);
      a.lastIndex = 0;
      return result;
    };
  }
  const comparableA = comparable(a);
  return (b: unknown) => compare(comparableA, comparable(b));
};

export class EqualsOperation<TParam> extends BaseOperation<TParam> {
  readonly propop = true;
  // `declare` so the field has no runtime initializer that would clobber
  // the value set by init() in the parent constructor.
  declare private _test: Tester;
  override init(): void {
    // Params can be a raw value, RegExp, or a custom tester function.
    this._test = createTester(this.params as unknown, this.options.compare);
  }
  next(item: unknown, key?: Key, parent?: unknown): void {
    if (this._test(item, key, parent)) {
      this.done = true;
      this.keep = true;
    }
  }
}

export const createEqualsOperation = (
  params: unknown,
  owneryQuery: unknown,
  options: Options,
): EqualsOperation<unknown> =>
  new EqualsOperation(params, owneryQuery, options);

export const numericalOperationCreator =
  (
    createNumericalOperation: OperationCreator<unknown>,
  ): OperationCreator<unknown> =>
  (params: unknown, owneryQuery: unknown, options: Options, name: string) => {
    return createNumericalOperation(params, owneryQuery, options, name);
  };

export const numericalOperation = (
  createTester: (value: unknown) => Tester,
): OperationCreator<unknown> =>
  numericalOperationCreator(
    (params: unknown, owneryQuery: unknown, options: Options, name: string) => {
      const typeofParams = typeof comparable(params);
      const test = createTester(params);
      return new EqualsOperation(
        ((b: unknown) => {
          const actualValue = b == null ? null : b;
          if ((params == null) !== (actualValue === null)) return false;
          return (
            typeof comparable(actualValue) === typeofParams && test(actualValue)
          );
          // EqualsOperation accepts a Tester as params; cast retains that contract.
        }) as unknown,
        owneryQuery,
        options,
        name,
      );
    },
  );

export type Options = {
  operations: {
    // Heterogeneous registry: each operator returns its own Operation subtype.
    // deno-lint-ignore no-explicit-any
    [identifier: string]: OperationCreator<any>;
  };
  compare: (a: unknown, b: unknown) => boolean;
};

const createNamedOperation = (
  name: string,
  params: unknown,
  parentQuery: unknown,
  options: Options,
): Operation<unknown> | null => {
  const operationCreator = options.operations[name];
  if (!operationCreator) {
    throwUnsupportedOperation(name);
  }
  return operationCreator(params, parentQuery, options, name);
};

const throwUnsupportedOperation = (name: string): never => {
  throw new Error(`Unsupported operation: ${name}`);
};

export const containsOperation = (
  query: unknown,
  options: Options,
): boolean => {
  if (query == null || typeof query !== "object") return false;
  for (const key in query as object) {
    if (
      Object.prototype.hasOwnProperty.call(options.operations, key) ||
      key.charAt(0) === "$"
    ) {
      return true;
    }
  }
  return false;
};

const createNestedOperation = (
  keyPath: Key[],
  nestedQuery: unknown,
  parentKey: string,
  owneryQuery: unknown,
  options: Options,
): NestedOperation => {
  if (containsOperation(nestedQuery, options)) {
    const [selfOperations, nestedOperations] = createQueryOperations(
      nestedQuery,
      parentKey,
      options,
    );
    if (nestedOperations.length) {
      throw new Error(
        `Property queries must contain only operations, or exact objects.`,
      );
    }
    return new NestedOperation(
      keyPath,
      nestedQuery,
      owneryQuery,
      options,
      selfOperations,
    );
  }
  return new NestedOperation(keyPath, nestedQuery, owneryQuery, options, [
    new EqualsOperation(nestedQuery, owneryQuery, options),
  ]);
};

export const createQueryOperation = <TItem, TSchema = TItem>(
  query: Query<TSchema>,
  owneryQuery: unknown = null,
  { compare, operations }: Partial<Options> = {},
): QueryOperation<TItem> => {
  const options: Options = {
    compare: compare || equals,
    operations: Object.assign({}, operations || {}),
  };

  const [selfOperations, nestedOperations] = createQueryOperations(
    query,
    null,
    options,
  );

  const ops: Operation<unknown>[] = [];

  if (selfOperations.length) {
    ops.push(
      new NestedOperation([], query, owneryQuery, options, selfOperations),
    );
  }

  ops.push(...nestedOperations);

  if (ops.length === 1) {
    return ops[0] as QueryOperation<TItem>;
  }
  return new QueryOperation<TItem>(query, owneryQuery, options, ops);
};

const createQueryOperations = (
  query: unknown,
  parentKey: string | null,
  options: Options,
): [Operation<unknown>[], NestedOperation[]] => {
  const selfOperations: Operation<unknown>[] = [];
  const nestedOperations: NestedOperation[] = [];
  if (!isVanillaObject(query)) {
    selfOperations.push(new EqualsOperation(query, query, options));
    return [selfOperations, nestedOperations];
  }
  const queryObj = query as Record<string, unknown>;
  for (const key in queryObj) {
    if (Object.prototype.hasOwnProperty.call(options.operations, key)) {
      const op = createNamedOperation(key, queryObj[key], queryObj, options);

      if (op) {
        if (!op.propop && parentKey && !options.operations[parentKey]) {
          throw new Error(
            `Malformed query. ${key} cannot be matched against property.`,
          );
        }
      }

      // A null op may just be a flag for another operation (like $options).
      if (op != null) {
        selfOperations.push(op);
      }
    } else if (key.charAt(0) === "$") {
      throwUnsupportedOperation(key);
    } else {
      nestedOperations.push(
        createNestedOperation(
          key.split("."),
          queryObj[key],
          key,
          queryObj,
          options,
        ),
      );
    }
  }

  return [selfOperations, nestedOperations];
};

export const createOperationTester =
  <TItem>(operation: Operation<TItem>) =>
  (item: TItem, key?: Key, owner?: unknown): boolean => {
    operation.reset();
    operation.next(item, key, owner);
    return operation.keep;
  };

export const createQueryTester = <TItem, TSchema = TItem>(
  query: Query<TSchema>,
  options: Partial<Options> = {},
): ((item: TItem, key?: Key, owner?: unknown) => boolean) => {
  return createOperationTester(
    createQueryOperation<TItem, TSchema>(query, null, options),
  );
};
