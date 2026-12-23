// MongoDB reads patterns with PCRE, a check with JavaScript. A pattern is
// rewritten in the syntax both read, so that the two give the same answer, and
// refused when no such writing exists. The rewritten text stays valid
// JavaScript: the driver only sends a RegExp, and drops its "s" flag.

import type { Condition } from "./condition.ts";

export type Pattern = { readonly source: string; readonly flags: string };

type Width = number | null;
type Part = {
  readonly text: string;
  readonly width: Width;
  readonly cost: number;
  readonly repeatable?: "group" | "never";
};
type ClassItem = { readonly text: string; readonly code: number | null };

const LONGEST = 30_000;
const MOST_REPEATS = 65_535;
const DEEPEST_GROUP = 200;
// PCRE compiles a pattern to at most 64 KiB, and copies a repeated group.
const LARGEST = 60_000;
const SET_SIZE = 35;

const SPACES = "\\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff";
const ANY = "[\\s\\S]";
const GROUPS: ReadonlySet<string> = new Set(["$and", "$or", "$nor"]);
const LISTS: ReadonlySet<string> = new Set(["$in", "$nin", "$all"]);
const PLAIN = /^\^?[\w :/@,;#=-]*$/;
const SPECIAL = /[\\^$.*+?()[\]{}|/]/;
const CATEGORY = /^(L[ultmo]?|M[nce]?|N[dlo]?|P[cdseifo]?|S[mcko]?|Z[slp]?)$/;
const GROUP_NAME = /^[\p{L}_][\p{L}\p{Nd}_]{0,31}$/u;

function refuse(why: string): never {
  throw new Error(
    `MongoDB and JavaScript do not read this pattern alike: ${why}`,
  );
}

function checkCode(code: number): void {
  if (code >= 0xd800 && code <= 0xdfff) refuse("half of a character");
  if (code === 0x2028 || code === 0x2029) refuse("a line separator");
}

function unescapedName(text: string): string {
  return text.replace(
    /\\u(?:\{([\da-fA-F]+)\}|([\da-fA-F]{4}))/g,
    (_escape, point, unit) =>
      String.fromCodePoint(Number.parseInt(point ?? unit, 16)),
  );
}

class Scanner {
  readonly source: string;
  readonly flags: string;
  readonly unicode: boolean;
  readonly groups: number;
  readonly names: ReadonlySet<string>;
  readonly named = new Set<string>();
  at = 0;
  opened = 0;
  depth = 0;
  // Groups that took part in every match up to here: the two engines disagree
  // on a reference to one that did not.
  sure: ReadonlySet<string> = new Set();

  constructor(source: string, flags: string) {
    this.source = source;
    this.flags = flags;
    this.unicode = flags.includes("u");
    const empty = new RegExp(`${source}|`, this.unicode ? "u" : "").exec("");
    this.groups = (empty?.length ?? 1) - 1;
    this.names = new Set(Object.keys(empty?.groups ?? {}));
  }

  peek(text: string): boolean {
    return this.source.startsWith(text, this.at);
  }

  take(text: string): boolean {
    if (!this.peek(text)) return false;
    this.at += text.length;
    return true;
  }

  match(sticky: RegExp): RegExpExecArray | null {
    sticky.lastIndex = this.at;
    const found = sticky.exec(this.source);
    if (found) this.at = sticky.lastIndex;
    return found;
  }

  branches(): { text: string; widths: Width[]; cost: number } {
    const before = this.sure;
    const texts: string[] = [];
    const widths: Width[] = [];
    let cost = 0;
    do {
      this.sure = before;
      const branch = this.sequence();
      texts.push(branch.text);
      widths.push(branch.width);
      cost += branch.cost + 3;
    } while (this.take("|"));
    if (texts.length > 1) this.sure = before;
    return { text: texts.join("|"), widths, cost };
  }

  sequence(): Part {
    let text = "";
    let width: Width = 0;
    let cost = 0;
    while (this.at < this.source.length && !this.peek("|") && !this.peek(")")) {
      const before = this.sure;
      const part = this.quantified(this.atom(), before);
      text += part.text;
      width = width === null || part.width === null ? null : width + part.width;
      cost += part.cost;
    }
    return { text, width, cost };
  }

  quantified(part: Part, before: ReadonlySet<string>): Part {
    const found = this.match(/(?:([*+?])|\{(\d+)(?:(,)(\d*))?\})\??/y);
    if (!found) return part;
    if (part.repeatable === "never") refuse("half of a character is repeated");
    const [text, sign, least, comma, most] = found;
    const min = sign ? (sign === "+" ? 1 : 0) : Number(least);
    const max = sign
      ? sign === "?"
        ? 1
        : Number.POSITIVE_INFINITY
      : comma
        ? most
          ? Number(most)
          : Number.POSITIVE_INFINITY
        : min;
    const highest = Number.isFinite(max) ? max : min + 1;
    if (highest > MOST_REPEATS) refuse("too many repetitions");
    if (min === 0) this.sure = before;
    const copies = part.repeatable === "group" ? Math.max(1, highest) : 1;
    return {
      text: part.text + text,
      width:
        part.width === 0
          ? 0
          : part.width !== null && min === max
            ? part.width * min
            : null,
      cost: (part.cost + (min === max ? 0 : 8)) * copies + 4,
    };
  }

  atom(): Part {
    const char = String.fromCodePoint(
      this.source.codePointAt(this.at) as number,
    );
    this.at += char.length;
    if (char === "(") return this.group();
    if (char === "[") return this.set();
    if (char === "\\") return this.escape();
    const lines = this.flags.includes("m");
    if (char === "^") {
      return { text: lines ? "(?:^|(?<=\\r))" : "^", width: 0, cost: 20 };
    }
    if (char === "$") {
      const text = lines ? "(?=\\r|$)" : `(?!${ANY})`;
      return { text, width: 0, cost: SET_SIZE + 10 };
    }
    if (char === ".") {
      const text = this.flags.includes("s") ? ANY : "[^\\n\\r]";
      return { text, width: 1, cost: SET_SIZE };
    }
    if (char === "{") return { text: "\\{", width: 1, cost: 2 };
    return this.literal(char.codePointAt(0) as number, char);
  }

  literal(code: number, raw?: string): Part {
    checkCode(code);
    const char = String.fromCodePoint(code);
    const text =
      code < 0x20
        ? `\\x${code.toString(16).padStart(2, "0")}`
        : (raw ?? (SPECIAL.test(char) ? `\\${char}` : char));
    const halves = code > 0xffff && !this.unicode;
    return {
      text,
      width: 1,
      cost: code < 0x80 ? 2 : 5,
      ...(halves && { repeatable: "never" }),
    };
  }

  group(): Part {
    this.depth++;
    if (this.depth > DEEPEST_GROUP) refuse("too many groups in one another");
    const before = this.sure;
    let opening = "(";
    let kind: "group" | "ahead" | "behind" = "group";
    let negative = false;
    const own: string[] = [];
    if (this.peek("?")) {
      const found = this.match(/\?(?::|=|!|<=|<!|-?i:|<([^>]*)>)/y);
      if (!found) refuse("options inside the pattern");
      const [text, written] = found;
      opening += unescapedName(text);
      if (written !== undefined) {
        const name = unescapedName(written);
        if (!GROUP_NAME.test(name)) refuse(`a group named "${name}"`);
        if (this.named.has(name)) refuse(`two groups named "${name}"`);
        this.named.add(name);
        own.push(name);
      }
      if (text === "?=" || text === "?!") kind = "ahead";
      if (text === "?<=" || text === "?<!") kind = "behind";
      negative = text.endsWith("!");
    }
    if (opening === "(" || own.length > 0) own.push(String(++this.opened));
    const inside = this.branches();
    this.at++;
    this.depth--;
    if (negative) this.sure = before;
    else if (own.length > 0) this.sure = new Set([...this.sure, ...own]);
    const [width] = inside.widths;
    if (kind === "behind" && inside.widths.includes(null)) {
      refuse("a lookbehind of variable length");
    }
    const same = inside.widths.every((other) => other === width);
    return {
      text: `${opening}${inside.text})`,
      width: kind === "group" ? (same ? width : null) : 0,
      cost: inside.cost + 6,
      repeatable: "group",
    };
  }

  // The code of a character given by an escape, or null for any other escape.
  code(): number | null {
    const hex = this.match(/x([\da-fA-F]{2})/y);
    if (hex) return Number.parseInt(hex[1], 16);
    if (this.unicode) {
      const point = this.match(/u\{([\da-fA-F]+)\}/y);
      if (point) return Number.parseInt(point[1], 16);
    }
    const unit = this.match(/u([\da-fA-F]{4})/y);
    if (unit) {
      const high = Number.parseInt(unit[1], 16);
      if (high < 0xd800 || high > 0xdbff) return high;
      const low = this.match(/\\u([dD][c-fC-F][\da-fA-F]{2})/y);
      if (!low) return high;
      return (
        0x10000 + (high - 0xd800) * 0x400 + Number.parseInt(low[1], 16) - 0xdc00
      );
    }
    const control = this.match(/c([a-zA-Z])/y);
    if (control) return control[1].charCodeAt(0) % 32;
    if (this.take("v")) return 0x0b;
    const octal = this.match(/[0-3][0-7]{0,2}|[4-7][0-7]?/y);
    if (octal) return Number.parseInt(octal[0], 8);
    const digit = this.match(/[89]/y);
    return digit ? digit[0].charCodeAt(0) : null;
  }

  property(): string | null {
    const found = this.unicode ? this.match(/[pP]\{([^}]*)\}/y) : null;
    if (!found) return null;
    if (!CATEGORY.test(found[1])) refuse(`the property "${found[1]}"`);
    return `\\${found[0]}`;
  }

  other(): string {
    const char = String.fromCodePoint(
      this.source.codePointAt(this.at) as number,
    );
    if (/[a-zA-Z]/.test(char)) refuse(`"\\${char}"`);
    checkCode(char.codePointAt(0) as number);
    this.at += char.length;
    return `\\${char}`;
  }

  escape(): Part {
    const type = this.match(/[dDwW]/y);
    if (type) return { text: `\\${type[0]}`, width: 1, cost: 2 };
    const space = this.match(/[sS]/y);
    if (space) {
      const negated = space[0] === "S" ? "^" : "";
      return { text: `[${negated}${SPACES}]`, width: 1, cost: 2 * SET_SIZE };
    }
    const bound = this.match(/[bB]/y);
    if (bound) return { text: `\\${bound[0]}`, width: 0, cost: 1 };
    const line = this.match(/[tnrf]/y);
    if (line) return { text: `\\${line[0]}`, width: 1, cost: 2 };
    const reference = this.reference();
    if (reference) return reference;
    const property = this.property();
    if (property) return { text: property, width: 1, cost: 5 };
    const code = this.code();
    if (code !== null) return this.literal(code);
    return { text: this.other(), width: 1, cost: 3 };
  }

  reference(): Part | null {
    const start = this.at;
    const found =
      this.match(/([1-9]\d*)/y) ??
      (this.names.size > 0 ? this.match(/k<([^>]*)>/y) : null);
    if (!found) return null;
    const [text, group] = found.map(unescapedName);
    if (!text.startsWith("k") && Number(group) > this.groups) {
      this.at = start;
      return null;
    }
    if (!this.sure.has(group)) {
      refuse(`a reference to a group that may not have matched, "\\${text}"`);
    }
    return { text: `(?:\\${text})`, width: null, cost: 8 };
  }

  classItem(): ClassItem {
    if (!this.take("\\")) {
      const code = this.source.codePointAt(this.at) as number;
      const char = String.fromCodePoint(code);
      this.at += char.length;
      checkCode(code);
      if (code > 0xffff && !this.unicode) {
        refuse("a character class on halves of characters");
      }
      if (char === "[") return { text: "\\[", code };
      return { text: code < 0x20 ? this.literal(code).text : char, code };
    }
    const type = this.match(/[dDwW]/y);
    if (type) return { text: `\\${type[0]}`, code: null };
    if (this.take("s")) return { text: SPACES, code: null };
    if (this.take("S")) return { text: "", code: null };
    if (this.take("b")) return { text: "\\x08", code: 8 };
    if (this.take("-")) return { text: "\\-", code: 45 };
    const line = this.match(/[tnrf]/y);
    if (line) {
      const code = { t: 9, n: 10, r: 13, f: 12 }[line[0]] as number;
      return { text: `\\${line[0]}`, code };
    }
    const property = this.property();
    if (property) return { text: property, code: null };
    const code = this.code();
    if (code === null) {
      const text = this.other();
      return { text, code: text.codePointAt(1) as number };
    }
    if (code > 0xffff && !this.unicode) {
      refuse("a character class on halves of characters");
    }
    const { text } = this.literal(code);
    return { text: text === "-" ? "\\-" : text, code };
  }

  set(): Part {
    const negated = this.take("^");
    let items = "";
    let notSpaces = false;
    const next = (): ClassItem => {
      if (this.peek("\\S")) notSpaces = true;
      return this.classItem();
    };
    while (!this.take("]")) {
      const from = next();
      items += from.text;
      if (!this.peek("-") || this.peek("-]")) continue;
      this.at++;
      const to = next();
      const range = from.code !== null && to.code !== null;
      items += `${range ? "-" : "\\-"}${to.text}`;
    }
    const cost = SET_SIZE + items.length * 2;
    if (!notSpaces) {
      const empty = negated ? ANY : "(?!)";
      const text = items === "" ? empty : `[${negated ? "^" : ""}${items}]`;
      return { text, width: 1, cost };
    }
    const rest = items === "" ? "(?!)" : `[${items}]`;
    return {
      text: negated ? `(?:(?!${rest})[${SPACES}])` : `(?:[^${SPACES}]|${rest})`,
      width: 1,
      cost: cost + 3 * SET_SIZE,
      repeatable: "group",
    };
  }
}

export function sharedPattern(source: string, flags: string): Pattern {
  const other = /[^dgimsu]/.exec(flags);
  if (other) refuse(`the option "${other[0]}"`);
  new RegExp(source, flags);
  const kept = [...flags].filter((flag) => "imu".includes(flag)).join("");
  if (PLAIN.test(source) && source.length < LONGEST && !kept.includes("m")) {
    return { source, flags: kept };
  }
  const { text, cost } = new Scanner(source, flags).branches();
  if (text.length > LONGEST || cost > LARGEST) refuse("it is too large");
  return { source: text, flags: kept };
}

function sharedRegex({ $regex, $options }: Condition): Condition {
  const isText = typeof $regex === "string";
  const { source, flags } = isText
    ? { source: $regex, flags: "" }
    : ($regex as RegExp);
  const asked = String($options ?? flags);
  const shared = sharedPattern(source, asked);
  const options = shared.flags.replace("u", "");
  if (isText && shared.source === source && options === asked) {
    return { $regex, ...($options !== undefined && { $options }) };
  }
  return {
    $regex: shared.source,
    ...(options !== "" && { $options: options }),
  };
}

type Rewrite = (value: unknown, name: string) => unknown;

function eachItem(value: unknown, rewrite: (item: unknown) => unknown) {
  if (!Array.isArray(value)) return value;
  const items = value.map((item) => rewrite(item));
  return items.some((item, index) => item !== value[index]) ? items : value;
}

function eachField(value: unknown, rewrite: Rewrite): unknown {
  if (value === null || typeof value !== "object") return value;
  const record = value as Condition;
  let changed = false;
  const fields: [string, unknown][] = [];
  for (const [name, nested] of Object.entries(record)) {
    const other = rewrite(nested, name);
    fields.push([name, other]);
    changed ||= other !== nested;
  }
  return changed ? Object.fromEntries(fields) : value;
}

const startsWithOperator = (value: unknown): boolean => {
  if (value === null || typeof value !== "object") return false;
  const [first] = Object.keys(value);
  return first?.startsWith("$") === true && !GROUPS.has(first);
};

const inFields: Rewrite = (value, name) =>
  GROUPS.has(name)
    ? eachItem(value, (part) => eachField(part, inFields))
    : inOperand(value);

const inOperators: Rewrite = (value, name) => {
  if (name === "$not") return inOperand(value);
  if (LISTS.has(name)) return eachItem(value, inOperand);
  if (name !== "$elemMatch") return value;
  return startsWithOperator(value)
    ? inOperand(value)
    : eachField(value, inFields);
};

function inOperand(value: unknown): unknown {
  if (value instanceof RegExp) {
    const { source, flags } = sharedPattern(value.source, value.flags);
    return source === value.source && flags === value.flags
      ? value
      : new RegExp(source, flags);
  }
  if (!startsWithOperator(value)) return value;
  const record = value as Condition;
  if (record.$regex === undefined) return eachField(record, inOperators);
  const { $regex, $options, ...others } = record;
  const written = sharedRegex(record);
  const rest = eachField(others, inOperators) as Condition;
  return written.$regex === $regex &&
    written.$options === $options &&
    rest === others
    ? value
    : { ...rest, ...written };
}

// The condition itself when MongoDB reads each of its patterns as they are. A
// pattern inside a plain value is no pattern to match, and stays.
export function sharedPatterns(condition: Condition): Condition {
  return eachField(condition, inFields) as Condition;
}
