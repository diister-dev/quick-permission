import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type Db, MongoClient } from "mongodb";
import ts from "typescript";
import * as library from "../mod.ts";
import { assert, assertEquals } from "./+assert.ts";

const MONGO_URL =
  process.env.MONGO_URL ?? "mongodb://localhost:27017/?directConnection=true";
const PACKAGE = '"@diister/quick-permission"';
const LIBRARY = fileURLToPath(new URL("..", import.meta.url));
const IMPORT = /^import [^;]+;\n/gm;

type Example = { readonly name: string; readonly source: string };

function blocksOf(markdown: string): string[] {
  return [...markdown.matchAll(/^```ts\n(.*?)^```$/gms)].map(
    ([, code]) => code,
  );
}

// The first example of a page declares the names that the ones without an
// import reuse; any other example stands on its own.
function examplesOf(page: string, markdown: string): Example[] {
  const [first, ...others] = blocksOf(markdown);
  const alone = others.filter((code) => code.includes(PACKAGE));
  const sharing = others.filter((code) => !code.includes(PACKAGE));
  const imported = new Set(first.match(IMPORT)?.join("").match(/\w+/g));
  const missing = Object.keys(library).filter((name) => !imported.has(name));
  const shared = [
    `import { ${missing.join(", ")} } from ${PACKAGE};\n`,
    ...sharing.flatMap((code) => code.match(IMPORT) ?? []),
    first,
    ...sharing.map((code) => `{\n${code.replace(IMPORT, "")}}\n`),
  ].join("");
  return [
    { name: `${page}: shared`, source: shared },
    ...alone.map((source, index) => ({
      name: `${page}: alone ${index + 1}`,
      source: `${source}\nexport {};\n`,
    })),
  ];
}

function typeErrors(examples: readonly Example[]): string[] {
  const sources = new Map(
    examples.map(({ source }, index) => [
      join(LIBRARY, "test", `example-${index}.ts`).replaceAll("\\", "/"),
      source.replaceAll(PACKAGE, '"../mod.ts"'),
    ]),
  );
  const configPath = join(LIBRARY, "tsconfig.json");
  const { config } = ts.readConfigFile(configPath, ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, LIBRARY);
  options.noUnusedLocals = false;
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile: read, getSourceFile } = host;
  host.fileExists = (path) => sources.has(path) || fileExists(path);
  host.readFile = (path) => sources.get(path) ?? read(path);
  host.getSourceFile = (path, target, ...rest) => {
    const source = sources.get(path);
    return source === undefined
      ? getSourceFile(path, target, ...rest)
      : ts.createSourceFile(path, source, target);
  };
  const program = ts.createProgram([...sources.keys()], options, host);
  return [...sources.keys()].flatMap((path) =>
    ts
      .getPreEmitDiagnostics(program, program.getSourceFile(path))
      .map(({ start, messageText }) => {
        const line = sources.get(path)?.slice(0, start).split("\n").length;
        return `${path}:${line} ${ts.flattenDiagnosticMessageText(messageText, " ")}`;
      }),
  );
}

function expectedOf(source: string): string[] {
  const outputs = /^ *console\.log\(.*\);\n(?:}\n)?((?: *\/\/ .*\n)+)/gm;
  return [...source.matchAll(outputs)].map(([, comment]) =>
    comment.replace(/^ *\/\/ /gm, "").trim(),
  );
}

function written(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value) ?? "undefined";
}

const bare = (text: string) =>
  text.replace(/["'\\\s]/g, "").replace(/,(?=[\]}])/g, "");

// In a comment, `...` stands for anything, and `: ` after the value starts a
// remark.
function agrees(actual: string, expected: string): boolean {
  const pattern = bare(expected)
    .split("...")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return (
    new RegExp(`^${pattern}$`).test(actual) ||
    bare(expected).startsWith(`${actual}:`)
  );
}

async function load(source: string): Promise<Record<string, unknown>> {
  const folder = await mkdtemp(join(tmpdir(), "quick-permission-"));
  const file = join(folder, "example.ts");
  const mod = JSON.stringify(new URL("../mod.ts", import.meta.url).href);
  await writeFile(
    file,
    `export const logged: unknown[][] = [];
const console = { log: (...args: unknown[]) => logged.push(args) };
${source.replaceAll(PACKAGE, mod)}`,
  );
  return await import(pathToFileURL(file).href);
}

async function run({ source }: Example): Promise<string[]> {
  const { logged } = (await load(source)) as {
    readonly logged: readonly unknown[][];
  };
  return logged.map((args) => bare(args.map(written).join("")));
}

const read = (page: string) =>
  readFile(new URL(`../../${page}`, import.meta.url), "utf8");

test("documentation: the MongoDB list of the README shows the right rows, whole workspaces and secrets apart", async () => {
  const blocks = blocksOf(await read("README.md"));
  const source = blocks.find((code) => code.includes("function documentsOf("));
  assert(source, "the README has a list on MongoDB");
  const { documentsOf } = (await load(
    `${source}\nexport { documentsOf };\n`,
  )) as {
    documentsOf: (
      db: Db,
    ) => (accountId: string, workspaceId: string) => Promise<unknown[]>;
  };
  const client = await new MongoClient(MONGO_URL).connect();
  const db = client.db(`qp_readme_${Date.now()}`);
  try {
    const doc = (id: string, workspace: string, status: string) => ({
      _id: `document:${id}`,
      workspaceId: `workspace:${workspace}`,
      title: id,
      status,
    });
    const draft = doc("d1", "w1", "draft");
    const published = doc("d2", "w1", "published");
    const elsewhere = doc("d3", "w2", "published");
    type Stored = { _id: string };
    await db
      .collection<Stored>("documents")
      .insertMany([draft, published, elsewhere]);
    await db.collection<Stored & { documentId: string }>("links").insertMany(
      [draft, elsewhere].map(({ _id }) => ({
        _id: `link:${_id}`,
        documentId: _id,
        audience: "public",
        token: "secret",
      })),
    );
    const listDocuments = documentsOf(db);
    assertEquals(await listDocuments("account:ada", "workspace:w1"), [
      published,
    ]);
    assertEquals(await listDocuments("account:guest", "workspace:w1"), [draft]);
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});

test("documentation: every example compiles, runs and prints what its comments say", async () => {
  const examples: Example[] = [];
  for (const page of ["README.md", "docs/guide.md"]) {
    examples.push(...examplesOf(page, await read(page)));
  }
  assertEquals(typeErrors(examples), []);
  for (const example of examples) {
    const printed = await run(example);
    const expected = expectedOf(example.source);
    assertEquals(printed.length, expected.length, example.name);
    for (const [index, actual] of printed.entries()) {
      assert(
        agrees(actual, expected[index]),
        `${example.name}\nprints  ${actual}\nsays    ${bare(expected[index])}`,
      );
    }
  }
});
