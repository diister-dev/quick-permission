import { test } from "node:test";
import {
  ALL,
  action,
  createSystem,
  entity,
  type Grant,
  list,
  memory,
  permissions,
} from "../mod.ts";
import { assertEquals } from "./+assert.ts";

type Workspace = { _id: string; archived: boolean };
type Page = {
  _id: string;
  workspaceId: string;
  status: string;
  title: string;
  secret: string;
};

const W1 = "workspace:w1";
const workspaceRows: Workspace[] = [{ _id: W1, archived: false }];
const pageRows: Page[] = [
  page("page:a1", W1, "draft"),
  page("page:a2", W1, "published"),
  page("page:b1", W1, "published"),
  page("page:other", "workspace:w2", "published"),
];

function page(_id: string, workspaceId: string, status: string): Page {
  return { _id, workspaceId, status, title: `Title of ${_id}`, secret: "s3" };
}

const workspace = entity("workspace", {
  load: (id) => workspaceRows.find((row) => row._id === id),
});
const pageEntity = workspace.child("page", {
  load: (workspaceId, id) =>
    pageRows.find((row) => row._id === id && row.workspaceId === workspaceId),
});
const pages = permissions(pageEntity, "pages", {
  create: action({ on: "parent" }),
  read: action({ fields: "doc" }),
  update: action({ fields: "input" }),
  list: list("read"),
});

function contextWith(...grants: Grant[]) {
  return createSystem({
    permissions: [pages],
    providers: [() => grants],
    storage: memory(),
  }).context({ subject: { id: "account:ada" } });
}

test("check: a condition is refused on a document that does not exist", async () => {
  const notDraft = contextWith(
    pages.grant("update", {
      on: [W1, ALL],
      where: { status: { $ne: "draft" } },
    }),
  );
  assertEquals((await notDraft.check("pages.update", W1, "page:a2")).ok, true);
  assertEquals(
    (await notDraft.check("pages.update", W1, "page:none")).ok,
    false,
  );
  assertEquals(
    (await notDraft.check("pages.update", W1, "page:other")).ok,
    false,
  );
});

test("check: a condition is refused on a parent that does not exist", async () => {
  const active = contextWith(
    pages.grant("create", {
      on: ALL,
      parents: { workspace: { archived: { $ne: true } } },
    }),
  );
  assertEquals((await active.check("pages.create", W1)).ok, true);
  assertEquals(
    (await active.check("pages.create", "workspace:none")).ok,
    false,
  );
});
