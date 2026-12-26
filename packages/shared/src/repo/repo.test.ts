import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as api from "../api-rest.js";
import type { DesignElement, InfraNode, Task } from "../schema.js";
import {
  checkoutForwardAt,
  diffProjects,
  fileNameForId,
  findRepoRoot,
  initRepo,
  loadBundle,
  projectTimeline,
  renderDiffMarkdown,
  repoConfig,
  RepoStore,
  validateRepo,
} from "./index.js";

const T = "2026-01-01T00:00:00.000Z";
const el = (id: string, extra: Partial<DesignElement> = {}) =>
  ({ id, type: "rectangle", name: id, x: 0, y: 0, width: 10, height: 10, updatedAt: T, ...extra }) as DesignElement;
const node = (id: string): InfraNode =>
  ({ id, kind: "backend", label: id, x: 0, y: 0, updatedAt: T }) as InfraNode;

let root: string;
let cfg: api.ApiConfig;

// CI sets GIT_AUTHOR_* / GIT_COMMITTER_*, which beat the repo's user.name; drop
// them so commits are authored by the identity each test configures.
const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/^GIT_(AUTHOR|COMMITTER)_/.test(k)),
);

function git(...args: string[]) {
  execFileSync("git", args, { cwd: root, stdio: "ignore", env: gitEnv });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "forward-repo-test-"));
  initRepo(root, { name: "Demo App" });
  cfg = repoConfig(root, { author: "tester" });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("repo mode through forward-core/api", () => {
  it("derives the project id from the manifest", () => {
    expect(cfg.projectId).toBe("demo-app");
    expect(findRepoRoot(join(root, ".forward"))).toBe(root);
  });

  it("saves elements as one file each and never persists a binding via saveElement", async () => {
    await api.saveElement(cfg, el("btn"));
    await api.bindApiToElement(cfg, "btn", { title: "POST /login", description: "Logs in" }, { version: "v1", changeLog: "first", action: "created" });
    // A save that (illegally, via a cast) carries a different binding keeps the stored one.
    await api.saveElement(cfg, { ...el("btn", { x: 5 }), apiBinding: { title: "HACK", description: "" } } as never);
    const [saved] = await api.fetchElements(cfg);
    expect(saved?.x).toBe(5);
    expect(saved?.apiBinding?.title).toBe("POST /login");
    expect(existsSync(join(root, ".forward/design/btn.json"))).toBe(true);
    expect(readFileSync(join(root, ".forward/design/btn.json"), "utf8").endsWith("\n")).toBe(true);
  });

  it("appends an immutable history entry with a diff on bind and unbind", async () => {
    await api.saveElement(cfg, el("btn"));
    await api.bindApiToElement(cfg, "btn", { title: "GET /a", description: "one" }, { version: "v1", changeLog: "c1", action: "created" });
    await api.bindApiToElement(cfg, "btn", { title: "GET /a", description: "two" }, { version: "v2", changeLog: "c2" });
    await api.unbindApiFromElement(cfg, "btn", { version: "v3", changeLog: "gone", endpoint: { title: "GET /a" } } as never);
    const { timelines } = await api.fetchTimelinesConditional(cfg, undefined);
    const entries = timelines.btn ?? [];
    expect(entries.map((e) => e.action)).toEqual(["created", "modified", "deleted"]);
    expect(entries[1]?.diff?.added).toBe(1);
    expect(entries.every((e) => e.author === "tester")).toBe(true);
    expect(readdirSync(join(root, ".forward/history/btn"))).toHaveLength(3);
    expect((await api.fetchElements(cfg))[0]?.apiBinding).toBeUndefined();
  });

  it("keeps history in write order when entries share a millisecond", () => {
    const store = new RepoStore(root, { author: "tester", now: () => new Date(T) });
    store.saveElement(el("btn"));
    store.bind("btn", { binding: { title: "GET /a", description: "one" }, action: "created" });
    store.bind("btn", { binding: { title: "GET /a", description: "two" } });
    store.unbind("btn", {});
    store.bind("btn", { binding: { title: "GET /a", description: "back" }, action: "created" });
    const entries = store.timelines().btn ?? [];
    expect(entries.map((e) => e.action)).toEqual(["created", "modified", "deleted", "created"]);
    const stamps = entries.map((e) => e.timestamp);
    expect(stamps).toEqual([...stamps].sort((a, b) => a - b));
    expect(new Set(stamps).size).toBe(4);
  });

  it("cascades element deletes to the subtree and keeps history", async () => {
    await api.saveElement(cfg, el("frame"));
    await api.saveElement(cfg, el("child", { parentId: "frame" }));
    await api.saveElement(cfg, el("other"));
    await api.bindApiToElement(cfg, "child", { title: "x", description: "" }, { version: "v1", changeLog: "" });
    const deleted = await api.deleteElement(cfg, "frame");
    expect(deleted.sort()).toEqual(["child", "frame"]);
    expect((await api.fetchElements(cfg)).map((e) => e.id)).toEqual(["other"]);
    expect((await api.fetchTimelinesConditional(cfg, undefined)).timelines.child).toHaveLength(1);
  });

  it("cascades infra node and MCP server deletes like the server", async () => {
    await api.saveInfraNode(cfg, node("a"));
    await api.saveInfraNode(cfg, node("b"));
    await api.saveInfraEdge(cfg, { id: "e", from: "a", to: "b", updatedAt: T });
    await api.deleteInfraNode(cfg, "a");
    expect((await api.fetchInfra(cfg)).edges).toEqual([]);

    await api.saveMcpServer(cfg, { id: "s", label: "S", transport: "stdio", origin: "built", tools: [], x: 0, y: 0, updatedAt: T } as never);
    await api.saveAgentNode(cfg, { id: "ag", label: "A", mcpServerIds: ["s"], x: 0, y: 0, updatedAt: T } as never);
    await api.deleteMcpServer(cfg, "s");
    expect((await api.fetchAgents(cfg)).agents[0]?.mcpServerIds).toEqual([]);
  });

  it("rejects invalid bodies with a readable 400", async () => {
    await expect(api.saveInfraNode(cfg, { id: "x" } as never)).rejects.toThrow(/Invalid infra node/);
    await expect(api.patchElement(cfg, "missing", { x: 1 })).rejects.toThrow(/No design element "missing"/);
  });

  it("assigns task keys and preserves createdAt", async () => {
    const task = { id: "t1", title: "Do it", createdAt: T, updatedAt: T } as Task;
    await api.saveTask(cfg, task);
    await api.saveTask(cfg, { ...task, createdAt: "2030-01-01T00:00:00.000Z", title: "Done" });
    const [saved] = await api.fetchTasks(cfg);
    expect(saved?.key).toMatch(/^FWD-\d+$/);
    expect(saved?.createdAt).toBe(T);
    expect(saved?.title).toBe("Done");
  });

  it("creates and restores checkpoints", async () => {
    await api.saveElement(cfg, el("keep"));
    const cp = await api.createCheckpoint(cfg, { title: "Before", description: "", tag: "checkpoint" });
    expect(cp.changes).toEqual([{ layer: "DESIGN", n: 1 }]);
    await api.saveElement(cfg, el("extra"));
    await api.deleteElement(cfg, "keep");
    await api.restoreCheckpoint(cfg, cp.id);
    expect((await api.fetchElements(cfg)).map((e) => e.id)).toEqual(["keep"]);
  });

  it("saves many elements in one call, all or nothing", async () => {
    const saved = await api.saveElements(cfg, [el("frame", { type: "frame" }), el("child", { parentId: "frame" })]);
    expect(saved.map((e) => e.id)).toEqual(["frame", "child"]);
    expect((await api.fetchElements(cfg)).map((e) => e.id).sort()).toEqual(["child", "frame"]);
    // One invalid element (or a repeated id) and nothing is written.
    await expect(api.saveElements(cfg, [el("ok"), { ...el("bad"), width: -1 }])).rejects.toThrow(/design element \[1\] at width/);
    await expect(api.saveElements(cfg, [el("dup"), el("dup")])).rejects.toThrow(/Duplicate design element id "dup"/);
    expect((await api.fetchElements(cfg)).map((e) => e.id).sort()).toEqual(["child", "frame"]);
  });

  it("fetches a single element without listing the collection", async () => {
    await api.saveElement(cfg, el("one"));
    const requests: string[] = [];
    const transport = cfg.transport!;
    cfg.transport = async (request) => {
      requests.push(request.path);
      return transport(request);
    };
    const found = await api.fetchElement(cfg, "one");
    expect(found?.id).toBe("one");
    expect(await api.fetchElement(cfg, "missing")).toBeUndefined();
    expect(requests).toEqual(["/elements/one", "/elements/missing"]);
  });

  it("keeps odd ids inside their directory", async () => {
    const id = "../../etc/passwd";
    await api.saveElement(cfg, el(id));
    expect(fileNameForId(id)).not.toContain("/");
    expect((await api.fetchElements(cfg)).map((e) => e.id)).toEqual([id]);
    await api.deleteElement(cfg, id);
    expect(await api.fetchElements(cfg)).toEqual([]);
  });
});

describe("git integration", () => {
  beforeEach(() => {
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Ada");
    git("config", "user.email", "ada@example.com");
    git("config", "commit.gpgsign", "false");
  });

  it("builds the project timeline from commits plus uncommitted work", async () => {
    await api.saveElement(cfg, el("btn"));
    await api.saveInfraNode(cfg, node("api"));
    git("add", "-A");
    git("commit", "-qm", "Add login button");
    await api.bindApiToElement(cfg, "btn", { title: "POST /login", description: "" }, { version: "v1", changeLog: "Documented login", action: "created" });

    const events = projectTimeline(root);
    const api0 = events.find((e) => e.domain === "api");
    expect(api0).toMatchObject({ action: "created", targetId: "btn", title: "POST /login", detail: "Documented login" });
    // The doc save also rewrote design/btn.json; that pairs with the api event and is not repeated.
    expect(events.filter((e) => e.domain === "design" && e.action === "modified")).toHaveLength(0);
    expect(events.find((e) => e.domain === "infra")).toMatchObject({ action: "created", author: "Ada" });
    expect((await api.fetchProjectTimeline(cfg)).length).toBe(events.length);
  });

  it("invalidates the cached project timeline when a dirty record changes", async () => {
    await api.saveElement(cfg, el("live", { name: "Before" }));
    expect(projectTimeline(root).some((event) => event.title === "Before")).toBe(true);
    await api.saveElement(cfg, el("live", { name: "After update" }));
    expect(projectTimeline(root).some((event) => event.title === "After update")).toBe(true);
  });

  it("diffs a past ref against the working tree into a PR digest", async () => {
    await api.saveElement(cfg, el("btn"));
    await api.saveElement(cfg, el("old"));
    await api.bindApiToElement(cfg, "old", { title: "GET /old", description: "" }, { version: "v1", changeLog: "" });
    git("add", "-A");
    git("commit", "-qm", "base");

    await api.bindApiToElement(cfg, "btn", { title: "POST /login", description: "Body: email" }, { version: "v1", changeLog: "Login endpoint", action: "created" });
    await api.unbindApiFromElement(cfg, "old", { version: "v2", changeLog: "Retired" });
    await api.saveInfraNode(cfg, node("db"));

    const baseRoot = checkoutForwardAt(root, "HEAD");
    expect(baseRoot).toBeDefined();
    const diff = diffProjects(loadBundle(baseRoot!, { timeline: false }), loadBundle(root, { timeline: false }));
    expect(diff.api.toIntegrate.map((c) => c.title)).toEqual(["POST /login"]);
    expect(diff.api.toIntegrate[0]?.changeLogs).toEqual(["Login endpoint"]);
    expect(diff.api.toRemove.map((c) => c.title)).toEqual(["GET /old"]);
    expect(diff.layers.find((l) => l.layer === "Infra nodes")?.added).toEqual(["db (db)"]);
    // A doc-only change is not reported as a design change.
    expect(diff.layers.find((l) => l.layer === "Design elements")).toBeUndefined();
    const md = renderDiffMarkdown(diff);
    expect(md).toContain("<!-- forward-digest -->");
    expect(md).toContain("**POST /login**");
    rmSync(baseRoot!, { recursive: true, force: true });
  });

  it("fences a doc diff so a code block in the doc can't end it early", async () => {
    const doc = (body: string) => `Add an item.\n\n**Body**\n\`\`\`json\n${body}\n\`\`\`\n\n**201** the item.`;
    await api.saveElement(cfg, el("add"));
    await api.bindApiToElement(cfg, "add", { title: "POST /items", description: doc('{ "name": "Oat milk" }') }, { version: "v1", changeLog: "" });
    git("add", "-A");
    git("commit", "-qm", "base");
    await api.bindApiToElement(cfg, "add", { title: "POST /items", description: doc('{ "name": "Oat milk", "quantity": 2 }') }, { version: "v2", changeLog: "Quantity" });

    const baseRoot = checkoutForwardAt(root, "HEAD");
    const md = renderDiffMarkdown(diffProjects(loadBundle(baseRoot!, { timeline: false }), loadBundle(root, { timeline: false })));
    rmSync(baseRoot!, { recursive: true, force: true });

    const lines = md.split("\n");
    const open = lines.findIndex((l) => /^\s*`{3,}diff$/.test(l));
    const fence = lines[open]!.trim().slice(0, -"diff".length);
    // CommonMark: a line of only backticks, at least as long as the opening run, closes the block.
    const close = lines.findIndex((l, i) => i > open && /^\s*`+\s*$/.test(l) && l.trim().length >= fence.length);
    const block = lines.slice(open + 1, close).join("\n");
    expect(block).toContain('+ { "name": "Oat milk", "quantity": 2 }');
    expect(block).toContain("**201** the item.");
    expect(lines[close + 2]?.trim()).toBe("</details>");
  });

  describe("contributor roster", () => {
    let n = 0;
    /** One commit touching `.forward/`, authored by `name <email>`. */
    async function commitAs(name: string, email: string, config: api.ApiConfig = cfg) {
      await api.saveElement(config, el(`el${++n}`));
      git("add", "-A");
      git("-c", `user.name=${name}`, "-c", `user.email=${email}`, "commit", "-qm", "x");
    }

    it("lists who committed to .forward/, and nobody else", async () => {
      await commitAs("Ada", "ada@example.com");
      git("commit", "-q", "--allow-empty", "--author=Outsider <o@example.com>", "-m", "unrelated");
      const { members, shallow } = await api.listMembers(cfg);
      expect(shallow).toBe(false);
      expect(members).toHaveLength(1);
      expect(members[0]).toMatchObject({ uid: "Ada", name: "Ada", email: "ada@example.com", bot: false });
      expect(Date.parse(members[0]!.addedAt)).not.toBeNaN();
    });

    it("has no row for the current author until they commit", async () => {
      expect((await api.listMembers(cfg)).members).toEqual([]);
      await commitAs("Ada", "ada@example.com");
      expect((await api.listMembers(repoConfig(root, { author: "Newhire" }))).members.map((m) => m.uid)).toEqual(["Ada"]);
    });

    it("does not split an agent-tagged author from their git identity", async () => {
      await commitAs("Ada", "ada@example.com");
      const agent = repoConfig(root, { author: "Ada via claude" });
      expect((await api.listMembers(agent)).members.map((m) => m.uid)).toEqual(["Ada"]);
    });

    it("carries no role or avatar", async () => {
      await commitAs("Ada", "ada@example.com");
      const [row] = (await api.listMembers(cfg)).members;
      expect(Object.keys(row!).sort()).toEqual(["addedAt", "bot", "email", "name", "uid"]);
    });

    it("applies .mailmap to the roster and the timeline", async () => {
      await commitAs("Bob", "bob@example.com");
      await commitAs("bobby", "bob@personal.example");
      writeFileSync(join(root, ".mailmap"), "Bob <bob@example.com> bobby <bob@personal.example>\n");
      git("add", ".mailmap");
      git("commit", "-qm", "mailmap");
      const { members } = await api.listMembers(cfg);
      expect(members.map((m) => [m.uid, m.email])).toEqual([["Bob", "bob@example.com"]]);
      expect(new Set(projectTimeline(root).map((e) => e.author))).toEqual(new Set(["Bob"]));
    });

    it("picks up an uncommitted .mailmap edit", async () => {
      await commitAs("bobby", "bob@example.com");
      expect((await api.listMembers(cfg)).members.map((m) => m.uid)).toEqual(["bobby"]);
      writeFileSync(join(root, ".mailmap"), "Bob <bob@example.com>\n");
      expect((await api.listMembers(cfg)).members.map((m) => m.uid)).toEqual(["Bob"]);
    });

    it("marks bot commits", async () => {
      await commitAs("Ada", "ada@example.com");
      await commitAs("github-actions[bot]", "bot@users.noreply.github.com");
      const { members } = await api.listMembers(cfg);
      expect(members.map((m) => [m.uid, m.bot])).toEqual([["Ada", false], ["github-actions[bot]", true]]);
    });

    it("sees a new contributor on the next commit", async () => {
      await commitAs("Ada", "ada@example.com");
      expect((await api.listMembers(cfg)).members).toHaveLength(1);
      await commitAs("Grace", "grace@example.com");
      expect((await api.listMembers(cfg)).members.map((m) => m.uid)).toEqual(["Ada", "Grace"]);
    });

    it("survives an author name holding the field separator", async () => {
      await commitAs("ev\x1fil", "evil@example.com");
      const { members } = await api.listMembers(cfg);
      expect(members.map((m) => [m.uid, m.email])).toEqual([["ev\x1fil", "evil@example.com"]]);
      expect(Date.parse(members[0]!.addedAt)).not.toBeNaN();
    });

    it("survives a commit date beyond what a Date can hold", async () => {
      await api.saveElement(cfg, el("future"));
      git("add", "-A");
      git("commit", "-qm", "x", "--date=@9999999999999 +0000");
      const { members } = await api.listMembers(cfg);
      expect(members.map((m) => m.uid)).toEqual(["Ada"]);
      expect(Date.parse(members[0]!.addedAt)).not.toBeNaN();
    });

    it("reports a shallow clone as incomplete", async () => {
      await commitAs("Ada", "ada@example.com");
      await commitAs("Grace", "grace@example.com");
      const clone = mkdtempSync(join(tmpdir(), "forward-shallow-"));
      execFileSync("git", ["clone", "-q", "--depth", "1", `file://${root}`, clone], { stdio: "ignore", env: gitEnv });
      const { members, shallow } = await api.listMembers(repoConfig(clone));
      expect(shallow).toBe(true);
      expect(members.map((m) => m.uid)).toEqual(["Grace"]);
      rmSync(clone, { recursive: true, force: true });
    });
  });
});

describe("task identity", () => {
  const client = { reporter: "spoofed", activity: [{ id: "a1", kind: "event" as const, actor: "spoofed", at: T, verb: "created this task" }] };
  const task = (over: Partial<Task> = {}) => ({ id: "t1", key: "FWD-1", title: "T", createdAt: T, updatedAt: T, ...client, ...over }) as unknown as Task;

  it("stamps reporter and activity from the backend's author", async () => {
    await api.saveTask(cfg, task());
    const [saved] = await api.fetchTasks(cfg);
    expect(saved?.reporter).toBe("tester");
    expect(saved?.activity.map((a) => a.actor)).toEqual(["tester"]);
  });

  it("keeps the stored reporter and past actors when someone else updates the task", async () => {
    await api.saveTask(cfg, task());
    const other = repoConfig(root, { author: "Ada via claude" });
    const [prev] = await api.fetchTasks(other);
    await api.saveTask(other, {
      ...prev!,
      reporter: "spoofed",
      activity: [
        { ...prev!.activity[0]!, actor: "spoofed" },
        { id: "a2", kind: "comment", actor: "spoofed", at: T, body: "hi" },
      ],
    });
    const [saved] = await api.fetchTasks(cfg);
    expect(saved?.reporter).toBe("tester");
    expect(saved?.activity.map((a) => a.actor)).toEqual(["tester", "Ada via claude"]);
  });

  it("leaves records written before stamping as they were", async () => {
    await api.saveTask(cfg, task());
    const file = join(root, ".forward", "tasks", `${fileNameForId("t1")}.json`);
    const stored = JSON.parse(readFileSync(file, "utf8")) as Task;
    writeFileSync(file, JSON.stringify({ ...stored, reporter: "canvas", activity: [{ ...stored.activity[0], actor: "canvas" }] }));
    const [prev] = await api.fetchTasks(cfg);
    await api.saveTask(cfg, { ...prev!, title: "Renamed" });
    const [saved] = await api.fetchTasks(cfg);
    expect(saved).toMatchObject({ title: "Renamed", reporter: "canvas" });
    expect(saved?.activity[0]?.actor).toBe("canvas");
  });
});

describe("validateRepo assignees", () => {
  const assigned = (who: string) => api.saveTask(cfg, { id: "t1", key: "FWD-1", title: "T", assignees: [who], createdAt: T, updatedAt: T } as unknown as Task);
  const warnings = () => validateRepo(root).filter((i) => i.message.includes("Assignee"));

  function commit() {
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Ada");
    git("config", "user.email", "ada@example.com");
    git("config", "commit.gpgsign", "false");
    git("add", "-A");
    git("commit", "-qm", "x");
  }

  it("warns about an assignee who isn't a contributor", async () => {
    await assigned("nobody");
    commit();
    expect(warnings()).toEqual([expect.objectContaining({ level: "warning", file: expect.stringContaining("tasks/") })]);
  });

  it("accepts a contributor", async () => {
    await assigned("Ada");
    commit();
    expect(warnings()).toEqual([]);
  });

  it("reports instead of crashing on a malformed commit", async () => {
    await assigned("Ada");
    commit();
    await api.saveElement(cfg, el("a"));
    git("add", "-A");
    git("-c", "user.name=ev\x1fil", "-c", "user.email=e@example.com", "commit", "-qm", "y");
    expect(warnings()).toEqual([]);
  });

  it("stays quiet with no git history to compare against", async () => {
    await assigned("nobody");
    expect(warnings()).toEqual([]);
  });

  it("stays quiet in a shallow clone, where the roster is incomplete", async () => {
    await assigned("nobody");
    commit();
    await api.saveElement(cfg, el("a"));
    git("add", "-A");
    git("commit", "-qm", "y");
    const clone = mkdtempSync(join(tmpdir(), "forward-shallow-"));
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${root}`, clone], { stdio: "ignore", env: gitEnv });
    expect(validateRepo(clone).filter((i) => i.message.includes("Assignee"))).toEqual([]);
    rmSync(clone, { recursive: true, force: true });
  });
});

describe("declared people", () => {
  beforeEach(() => {
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Ada");
    git("config", "user.email", "ada@example.com");
    git("config", "commit.gpgsign", "false");
  });
  const assigned = (who: string) => api.saveTask(cfg, { id: "t1", key: "FWD-1", title: "T", assignees: [who], createdAt: T, updatedAt: T } as unknown as Task);

  it("adds people to the roster before they commit, once, and satisfies validate", async () => {
    await api.saveElement(cfg, el("a"));
    git("add", "-A");
    git("commit", "-qm", "x");
    const lena = await api.savePerson(cfg, { id: " Lena Fischer ", email: "lena@example.com" });
    expect(lena).toMatchObject({ id: "Lena Fischer", email: "lena@example.com", addedBy: "tester" });
    // Ada is a contributor already; declaring her again doesn't list her twice.
    await api.savePerson(cfg, { id: "Ada" });
    const roster = await api.listMembers(cfg);
    expect(roster.members.map((m) => [m.uid, m.declared ?? false])).toEqual([["Ada", false], ["Lena Fischer", true]]);

    await assigned("Lena Fischer");
    git("add", "-A");
    git("commit", "-qm", "y");
    expect(validateRepo(root).filter((i) => i.message.includes("Assignee"))).toEqual([]);
    await assigned("Nobody");
    expect(validateRepo(root).filter((i) => i.message.includes("Assignee"))).toHaveLength(1);
  });

  it("keeps who added someone when they are re-declared, and 404s an unknown removal", async () => {
    const first = await api.savePerson(cfg, { id: "Lena" });
    const again = await api.savePerson(cfg, { id: "Lena", email: "l@example.com" });
    expect(again).toMatchObject({ addedAt: first.addedAt, email: "l@example.com" });
    await api.deletePerson(cfg, "Lena");
    expect(await api.fetchPeople(cfg)).toEqual([]);
    await expect(api.deletePerson(cfg, "Lena")).rejects.toThrow(/No declared person/);
  });
});

describe("validateRepo", () => {
  it("passes a clean project and flags broken files and dangling links", async () => {
    await api.saveElement(cfg, el("a"));
    expect(validateRepo(root)).toEqual([]);

    await api.saveElement(cfg, el("b", { parentId: "ghost" }));
    writeFileSync(join(root, ".forward/design/bad.json"), "{ nope");
    writeFileSync(join(root, ".forward/design/renamed.json"), JSON.stringify(el("not-renamed")));
    const issues = validateRepo(root);
    expect(issues.filter((i) => i.level === "error").map((i) => i.file).sort()).toEqual([
      ".forward/design/bad.json",
      ".forward/design/renamed.json",
    ]);
    expect(issues.find((i) => i.level === "warning")?.message).toMatch(/parentId "ghost"/);
  });

  it("warns about a child entirely outside its parent", async () => {
    await api.saveElement(cfg, el("frame", { type: "frame", x: 1000, y: 0, width: 400, height: 400 }));
    await api.saveElement(cfg, el("inside", { parentId: "frame", x: 1010, y: 10 }));
    await api.saveElement(cfg, el("lost", { parentId: "frame", x: 10, y: 10 }));
    expect(validateRepo(root).map((i) => i.message)).toEqual([expect.stringMatching(/"lost" is entirely outside its parent "frame"/)]);
  });

  it("warns on an unplottable due date and on dependency cycles", async () => {
    const t = (id: string, extra: Partial<Task>) => ({ id, title: id, createdAt: T, updatedAt: T, ...extra }) as Task;
    await api.saveTask(cfg, t("a", { dependsOn: ["b"], dueDate: "2026-02-01" }));
    await api.saveTask(cfg, t("b", { dependsOn: ["a"] }));
    // Written before due dates had to be ISO: the store no longer accepts it.
    writeFileSync(join(root, ".forward/tasks/c.json"), JSON.stringify(t("c", { dueDate: "Jun 24" })));
    await api.saveTask(cfg, t("d", { dependsOn: ["d"] }));
    const warnings = validateRepo(root).map((i) => `${i.level} ${i.file}: ${i.message}`);
    expect(warnings).toEqual([
      expect.stringMatching(/^warning \.forward\/tasks\/c\.json: Due date "Jun 24" isn't an ISO date/),
      expect.stringMatching(/^warning \.forward\/tasks\/a\.json: Dependency cycle: FWD-\d+ → FWD-\d+ → FWD-\d+\.$/),
      expect.stringMatching(/^warning \.forward\/tasks\/b\.json: Dependency cycle/),
      expect.stringMatching(/^warning \.forward\/tasks\/d\.json: Dependency cycle: (FWD-\d+) → \1\.$/),
    ]);
  });
});

describe("task start dates and the schedule digest", () => {
  const t = (id: string, extra: Partial<Task> = {}) =>
    ({ id, title: id, createdAt: T, updatedAt: T, ...extra }) as Task;

  it("round-trips startDate and rejects a non-ISO one with a readable 400", async () => {
    await api.saveTask(cfg, t("a", { startDate: "2026-03-02" }));
    expect((await api.fetchTasks(cfg))[0]?.startDate).toBe("2026-03-02");
    expect(JSON.parse(readFileSync(join(root, ".forward/tasks/a.json"), "utf8")).startDate).toBe("2026-03-02");
    await expect(api.saveTask(cfg, t("b", { startDate: "next week" }))).rejects.toThrow(/Invalid task.*ISO date/s);
    expect(validateRepo(root)).toEqual([]);
  });

  it("rejects a new or changed free-form due date but keeps an old one readable and editable", async () => {
    await expect(api.saveTask(cfg, t("new", { dueDate: "next week" }))).rejects.toThrow(
      /Invalid task at dueDate: Due date must be an ISO date \(YYYY-MM-DD\), got "next week"/,
    );
    await expect(api.saveTask(cfg, t("dt", { dueDate: "2026-03-02T10:00:00Z" }))).rejects.toThrow(/ISO date/);
    await expect(api.saveTask(cfg, t("bad", { dueDate: "2026-02-30" }))).rejects.toThrow(/ISO date/);
    expect((await api.fetchTasks(cfg)).map((x) => x.id)).toEqual([]);

    // A task written before the rule: it still loads, and edits that leave the date alone save.
    mkdirSync(join(root, ".forward/tasks"), { recursive: true });
    writeFileSync(join(root, ".forward/tasks/old.json"), JSON.stringify(t("old", { key: "FWD-1", dueDate: "Jun 24" })));
    const [old] = await api.fetchTasks(cfg);
    expect(old?.dueDate).toBe("Jun 24");
    await api.saveTask(cfg, { ...old!, status: "done" });
    expect((await api.fetchTasks(cfg))[0]).toMatchObject({ status: "done", dueDate: "Jun 24" });

    // Changing it must give an ISO date; clearing it is fine.
    await expect(api.saveTask(cfg, { ...old!, dueDate: "Jun 25" })).rejects.toThrow(/ISO date/);
    await api.saveTask(cfg, { ...old!, dueDate: "2026-06-24" });
    expect((await api.fetchTasks(cfg))[0]?.dueDate).toBe("2026-06-24");
    await api.saveTask(cfg, { ...old!, dueDate: "" });
    expect((await api.fetchTasks(cfg))[0]?.dueDate).toBe("");
  });

  it("reports moved and newly dated tasks with the head's gantt", async () => {
    await api.saveTask(cfg, t("moved", { startDate: "2026-03-02", dueDate: "2026-03-04" }));
    await api.saveTask(cfg, t("still", { dueDate: "2026-03-10" }));
    const before = loadBundle(root, { timeline: false });
    await api.saveTask(cfg, { ...(await api.fetchTasks(cfg)).find((x) => x.id === "moved")!, dueDate: "2026-03-09" });
    await api.saveTask(cfg, { ...(await api.fetchTasks(cfg)).find((x) => x.id === "still")!, title: "renamed" });
    await api.saveTask(cfg, t("ship", { type: "milestone", dueDate: "2026-03-20" }));
    await api.saveTask(cfg, t("undated"));

    const diff = diffProjects(before, loadBundle(root, { timeline: false }));
    expect(diff.schedule).toEqual([
      expect.objectContaining({ before: { start: "2026-03-02", end: "2026-03-04" }, after: { start: "2026-03-02", end: "2026-03-09" } }),
      expect.objectContaining({ milestone: true, after: { start: "2026-03-20", end: "2026-03-20" } }),
    ]);
    expect(diff.schedule[1]?.before).toBeUndefined();
    const md = renderDiffMarkdown(diff);
    expect(md).toContain("### Schedule");
    expect(md).toMatch(/moved \(moved\)\*\* · 2026-03-02 – 2026-03-04 → 2026-03-02 – 2026-03-09/);
    expect(md).toMatch(/ship \(ship\)\*\* ◆ · new · 2026-03-20/);
    expect(md).toContain("```mermaid\ngantt\n  title Demo App");

    // Nothing moved: no schedule section and no gantt.
    const same = diffProjects(loadBundle(root, { timeline: false }), loadBundle(root, { timeline: false }));
    expect(same.schedule).toEqual([]);
    expect(same.gantt).toBeUndefined();
  });
});

describe("importDesign (generated from frontend code)", () => {
  const origin = (key: string, route = "/login") => ({ kind: "code" as const, route, viewport: "1440x900", key });
  const imported = (id: string, key: string, extra: Partial<DesignElement> = {}) => {
    const { updatedAt: _u, ...rest } = el(id, extra);
    return { ...rest, parentId: null, z: 0, rotation: 0, origin: origin(key) };
  };
  const run = (elements: unknown[], opts: { prune?: boolean; dryRun?: boolean } = {}) =>
    api.importDesign(cfg, { elements: elements as never, ...opts });

  it("creates on first import and writes nothing when the code is unchanged", async () => {
    const first = await run([imported("a", "ka"), imported("b", "kb")]);
    expect(first.created).toEqual(["a", "b"]);
    const stored = (await api.fetchElements(cfg)).find((e) => e.id === "a");
    expect(stored?.origin?.hash).toMatch(/^[0-9a-f]{14}$/);
    const before = readFileSync(join(root, ".forward/design/a.json"), "utf8");
    const second = await run([imported("a", "ka"), imported("b", "kb")]);
    expect(second.unchanged).toEqual(["a", "b"]);
    expect(second.created.length + second.updated.length).toBe(0);
    expect(readFileSync(join(root, ".forward/design/a.json"), "utf8")).toBe(before);
  });

  it("updates an untouched import and keeps its API docs", async () => {
    await run([imported("a", "ka")]);
    await api.bindApiToElement(cfg, "a", { title: "POST /login", description: "" }, { version: "v1", changeLog: "", action: "created" });
    const res = await run([imported("a", "ka", { x: 40 })]);
    expect(res.updated).toEqual(["a"]);
    const a = (await api.fetchElements(cfg)).find((e) => e.id === "a");
    expect(a?.x).toBe(40);
    expect(a?.apiBinding?.title).toBe("POST /login");
  });

  it("reports an edited import as a conflict and leaves the edit alone", async () => {
    await run([imported("a", "ka")]);
    await api.patchElement(cfg, "a", { x: 99 });
    const res = await run([imported("a", "ka", { x: 40 })]);
    expect(res.conflicts).toEqual([{ id: "a", name: "a" }]);
    expect((await api.fetchElements(cfg)).find((e) => e.id === "a")?.x).toBe(99);
  });

  it("treats a page dragged elsewhere (frame plus contents) as untouched", async () => {
    const { importedElementId } = await import("../design-import.js");
    const frameId = importedElementId("/login", "1440x900", "page");
    const page = (dx: number, extra: Partial<DesignElement> = {}) => [
      imported(frameId, "page", { type: "frame", x: dx, width: 500, height: 500 }),
      imported("child", "kc", { x: dx + 10, y: 10, parentId: frameId, ...extra }),
    ];
    await run(page(0));
    // The canvas moves a frame's whole subtree together.
    await api.patchElement(cfg, frameId, { x: 300, y: 40 });
    await api.patchElement(cfg, "child", { x: 310, y: 50 });
    // Placement puts the re-capture at the frame's current position.
    const same = await run(page(300).map((e) => ({ ...e, y: e.y + 40 })));
    expect(same.conflicts).toEqual([]);
    expect(same.unchanged.sort()).toEqual(["child", frameId].sort());
    // A real change to the code still flows through.
    const changed = await run(page(300, { width: 99 }).map((e) => ({ ...e, y: e.y + 40 })));
    expect(changed.updated).toEqual(["child"]);
    // Moving only the child is an edit.
    await api.patchElement(cfg, "child", { x: 0 });
    expect((await run(page(300).map((e) => ({ ...e, y: e.y + 40 })))).conflicts).toEqual([{ id: "child", name: "child" }]);
  });

  it("treats a fractional canvas drag (float noise) as untouched", async () => {
    const { importedElementId } = await import("../design-import.js");
    const frameId = importedElementId("/login", "1440x900", "page");
    const at = (fx: number, fy: number) => [
      imported(frameId, "page", { type: "frame", x: fx, y: fy, width: 500, height: 500 }),
      imported("child", "kc", { x: fx + 100, y: fy + 30, parentId: frameId }),
    ];
    await run(at(0, 0));
    // A drag at zoom 0.75 in seven pointermoves, applied as the canvas does (x += dx).
    const els = await api.fetchElements(cfg);
    for (const e of els) {
      let { x, y } = e;
      for (let i = 0; i < 7; i++) {
        x += 13.7 / 0.75;
        y += 9.1 / 0.75;
      }
      await api.patchElement(cfg, e.id, { x, y });
    }
    const frame = (await api.fetchElements(cfg)).find((e) => e.id === frameId) as DesignElement;
    expect(Number.isInteger(frame.x)).toBe(false);
    const res = await run(at(frame.x, frame.y));
    expect(res.conflicts).toEqual([]);
    // A code change on a page sitting at a fractional position imports cleanly, twice.
    const moved = (await run(at(frame.x, frame.y).map((e) => (e.id === "child" ? { ...e, width: 42 } : e)))).updated;
    expect(moved).toEqual(["child"]);
    const again = await run(at(frame.x, frame.y).map((e) => (e.id === "child" ? { ...e, width: 42 } : e)));
    expect(again.conflicts).toEqual([]);
    expect(again.unchanged.sort()).toEqual(["child", frameId].sort());
  });

  it("never touches an adopted or hand-drawn element with the same id", async () => {
    await run([imported("a", "ka")]);
    const a = (await api.fetchElements(cfg)).find((e) => e.id === "a");
    const { origin: _o, apiBinding: _b, ...adopted } = a as DesignElement;
    await api.saveElement(cfg, adopted);
    await api.saveElement(cfg, el("drawn"));
    const res = await run([imported("a", "ka", { x: 40 }), imported("drawn", "kd", { x: 40 })]);
    expect(res.skipped).toEqual(["a", "drawn"]);
    const after = await api.fetchElements(cfg);
    expect(after.find((e) => e.id === "a")?.x).toBe(0);
    expect(after.find((e) => e.id === "drawn")?.origin).toBeUndefined();
  });

  it("lets a save keep or drop origin but never set or forge one", async () => {
    await run([imported("a", "ka")]);
    const a = (await api.fetchElements(cfg)).find((e) => e.id === "a") as DesignElement;
    // Keeping: a canvas edit sends origin back unchanged → kept with the import's hash.
    const { apiBinding: _b, ...rest } = a;
    await api.saveElement(cfg, { ...rest, x: 5, origin: { ...a.origin!, hash: "forged" } });
    const kept = (await api.fetchElements(cfg)).find((e) => e.id === "a");
    expect(kept?.origin?.hash).toBe(a.origin?.hash);
    // Setting: a hand-drawn element can't claim to be imported.
    await api.saveElement(cfg, { ...el("drawn"), origin: a.origin } as never);
    await api.patchElement(cfg, "drawn", { origin: a.origin } as never);
    expect((await api.fetchElements(cfg)).find((e) => e.id === "drawn")?.origin).toBeUndefined();
  });

  it("validates every element before writing any", async () => {
    await expect(run([imported("a", "ka"), { ...imported("b", "kb"), width: -1 }])).rejects.toThrow(/elements\.1/);
    await expect(run([imported("a", "ka"), { ...imported("c", "kc"), origin: undefined }])).rejects.toThrow(/missing origin/);
    await expect(run([imported("a", "ka"), imported("a", "ka2")])).rejects.toThrow(/duplicate/);
    expect(await api.fetchElements(cfg)).toEqual([]);
  });

  it("reports without writing on a dry run", async () => {
    const res = await run([imported("a", "ka")], { dryRun: true });
    expect(res).toMatchObject({ dryRun: true, created: ["a"] });
    expect(await api.fetchElements(cfg)).toEqual([]);
  });

  it("prunes only untouched, undocumented imports of the same route, never cascading", async () => {
    await run([
      imported("frame", "page", { type: "frame", width: 500, height: 500 }),
      imported("gone", "kg", { parentId: "frame" }),
      imported("edited", "ke"),
      imported("documented", "kdoc"),
      imported("holder", "kh", { type: "frame", width: 100, height: 100 }),
    ]);
    await api.importDesign(cfg, { elements: [{ ...imported("other", "ko"), origin: origin("ko", "/settings") }] as never });
    await api.patchElement(cfg, "edited", { x: 3 });
    await api.bindApiToElement(cfg, "documented", { title: "GET /x", description: "" }, { version: "v1", changeLog: "", action: "created" });
    await api.saveElement(cfg, el("mine", { parentId: "holder" })); // a designer nested their own element
    const res = await run([imported("frame", "page", { type: "frame", width: 500, height: 500 })], { prune: true });
    expect(res.removed.sort()).toEqual(["gone"]);
    expect(res.kept).toEqual(
      expect.arrayContaining([
        { id: "edited", reason: "edited" },
        { id: "documented", reason: "documented" },
        { id: "holder", reason: "has-kept-children" },
      ]),
    );
    const ids = (await api.fetchElements(cfg)).map((e) => e.id).sort();
    expect(ids).toEqual(["documented", "edited", "frame", "holder", "mine", "other"]);
  });

  it("caps the number of elements per import", async () => {
    const many = Array.from({ length: 5001 }, (_, i) => imported(`e${i}`, `k${i}`));
    await expect(run(many)).rejects.toThrow(/limit is 5000/);
  });

  it("leaves origin out of the PR digest's design changes", async () => {
    await run([imported("a", "ka")]);
    const before = loadBundle(root);
    const a = (await api.fetchElements(cfg)).find((e) => e.id === "a") as DesignElement;
    const { origin: _o, apiBinding: _b, ...adopted } = a;
    await api.saveElement(cfg, adopted);
    const digest = diffProjects(before, loadBundle(root));
    expect(digest.layers.find((l) => l.layer === "Design elements")).toBeUndefined();
    // …but it is summarised on its own line.
    expect(digest.adopted).toEqual(["a (a)"]);
    expect(renderDiffMarkdown(digest)).toMatch(/\*\*Adopted from code:\*\* 1 element — `a \(a\)`/);
    expect(renderDiffMarkdown({ ...digest, adopted: [] })).toMatch(/No changes/);
  });
});

describe("importDesign identity and dismissed drafts (through the real mapper)", () => {
  type N = { tag: string; rect: { x: number; y: number; w: number; h: number }; text?: string; style?: Record<string, string>; children?: N[] };
  const card = (y: number, text: string, w = 300): N => ({
    tag: "div",
    rect: { x: 0, y, w, h: 80 },
    style: { background: "#ffffff" },
    text,
  });
  const page = (children: N[]) => ({
    version: 1 as const,
    route: "/feed",
    viewport: { width: 1000, height: 800 },
    root: { tag: "body", rect: { x: 0, y: 0, w: 1000, h: 800 }, children },
  });
  const capture = async (children: N[], opts: { prune?: boolean; restoreDismissed?: boolean; dryRun?: boolean } = {}) => {
    const { mapSnapshot, placeSnapshots, CaptureSnapshot } = await import("../design-import.js");
    const snap = CaptureSnapshot.parse(page(children));
    const [at] = placeSnapshots([snap], await api.fetchElements(cfg));
    const { elements } = mapSnapshot(snap, { x: at?.x ?? 0, y: at?.y ?? 0 });
    return api.importDesign(cfg, { elements, ...opts });
  };
  const byText = async (text: string) => (await api.fetchElements(cfg)).filter((e) => e.text === text);

  it("keeps ids and API docs when a sibling is inserted before them", async () => {
    await capture([card(0, "Alpha"), card(100, "Beta")]);
    const [beta] = await byText("Beta");
    await api.bindApiToElement(cfg, beta!.id, { title: "GET /beta", description: "" }, { version: "v1", changeLog: "", action: "created" });

    const res = await capture([card(0, "Banner", 900), card(100, "Alpha"), card(200, "Beta")]);
    expect(res.created).toHaveLength(1); // only the banner
    expect(res.rematched.length).toBeGreaterThanOrEqual(1);
    expect(res.stale).toEqual([]);
    const after = await byText("Beta");
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(beta!.id);
    expect(after[0]?.apiBinding?.title).toBe("GET /beta");
    expect(after[0]?.y).toBe(200);
    // And it stays put on the next run.
    const again = await capture([card(0, "Banner", 900), card(100, "Alpha"), card(200, "Beta")]);
    expect(again.created.length + again.updated.length + again.rematched.length).toBe(0);
  });

  it("updates a draft in place when only its content changed", async () => {
    await capture([card(0, "Alpha"), card(100, "Beta")]);
    const [beta] = await byText("Beta");
    const res = await capture([card(0, "Alpha"), card(100, "Beta, renamed")]);
    expect(res.created).toEqual([]);
    expect(res.updated).toEqual([beta!.id]);
  });

  it("falls back to position for identical-looking siblings, without duplicate ids", async () => {
    await capture([card(0, "Same"), card(100, "Same")]);
    const res = await capture([card(0, "New", 500), card(100, "Same"), card(200, "Same")]);
    const ids = (await api.fetchElements(cfg)).map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(await byText("Same")).toHaveLength(2);
    expect(res.stale).toEqual([]);
  });

  it("remembers a deleted draft and doesn't recreate it, even after its key shifts", async () => {
    await capture([card(0, "Alpha"), card(100, "Noise")]);
    const [noise] = await byText("Noise");
    await api.deleteElement(cfg, noise!.id);
    expect(existsSync(join(root, `.forward/dismissed/${noise!.id}.json`))).toBe(true);
    const plain = await capture([card(0, "Alpha"), card(100, "Noise")]);
    expect(plain.dismissed).toEqual([noise!.id]);
    expect(await byText("Noise")).toHaveLength(0);
    // A sibling inserted before it shifts its positional key; it is still recognised.
    const shifted = await capture([card(0, "Banner", 900), card(100, "Alpha"), card(200, "Noise")]);
    expect(shifted.dismissed).toEqual([noise!.id]);
    expect(await byText("Noise")).toHaveLength(0);
    expect(validateRepo(root).filter((i) => i.level === "error")).toEqual([]);
  });

  it("brings dismissed drafts back on request, and prune forgets ones the code dropped", async () => {
    await capture([card(0, "Alpha"), card(100, "Gone soon"), card(200, "Back")]);
    for (const t of ["Gone soon", "Back"]) await api.deleteElement(cfg, (await byText(t))[0]!.id);
    // Restore brings back what the code still renders and clears its record.
    const restored = await capture([card(0, "Alpha"), card(100, "Gone soon"), card(200, "Back")], { restoreDismissed: true });
    expect(restored.restored).toHaveLength(2);
    expect(readdirSync(join(root, ".forward/dismissed"))).toEqual([]);
    // Also when the deleted draft's key shifted since (a banner above it).
    await api.deleteElement(cfg, (await byText("Back"))[0]!.id);
    const shifted = await capture([card(0, "Banner", 900), card(100, "Alpha"), card(200, "Gone soon"), card(300, "Back")], { restoreDismissed: true });
    expect(shifted.restored).toHaveLength(1);
    expect(readdirSync(join(root, ".forward/dismissed"))).toEqual([]);
    await capture([card(0, "Alpha"), card(100, "Gone soon"), card(200, "Back")], { prune: true });
    await api.deleteElement(cfg, (await byText("Gone soon"))[0]!.id);
    // Without `prune` a record the code no longer matches is kept; with it, forgotten.
    const kept = await capture([card(0, "Alpha"), card(200, "Back")]);
    expect(kept.forgotten).toEqual([]);
    const pruned = await capture([card(0, "Alpha"), card(200, "Back")], { prune: true });
    expect(pruned.forgotten).toHaveLength(1);
    expect(readdirSync(join(root, ".forward/dismissed"))).toEqual([]);
  });

  it("reports stale drafts without removing them unless asked", async () => {
    await capture([card(0, "Alpha"), card(100, "Beta")]);
    const res = await capture([card(0, "Alpha")]);
    expect(res.stale).toHaveLength(1);
    expect(res.removed).toEqual([]);
    expect(await byText("Beta")).toHaveLength(1);
  });

  it("does not remember deletions of hand-drawn or adopted elements", async () => {
    await api.saveElement(cfg, el("drawn"));
    await api.deleteElement(cfg, "drawn");
    expect(existsSync(join(root, ".forward/dismissed"))).toBe(false);
  });

  it("re-parents children of a dismissed container to the nearest ancestor that stays", async () => {
    const box = (children: N[]): N => ({ tag: "section", rect: { x: 0, y: 0, w: 600, h: 400 }, style: { background: "#eee" }, text: "Panel", children });
    await capture([box([card(10, "Inner")])]);
    const panel = (await api.fetchElements(cfg)).find((e) => e.name === "Panel");
    // Delete only the panel itself (no cascade), as an agent might.
    await api.deleteElement(cfg, panel!.id, { cascade: false });
    await capture([box([card(10, "Inner")])]);
    const [inner] = await byText("Inner");
    const parent = (await api.fetchElements(cfg)).find((e) => e.id === inner?.parentId);
    expect(parent?.type).toBe("frame");
    expect(parent?.origin?.key).toBe("page");
  });
});

describe("importDesign never moves API docs onto a different element", () => {
  type N = {
    tag: string;
    rect: { x: number; y: number; w: number; h: number };
    text?: string;
    style?: Record<string, string>;
    attrs?: Record<string, string>;
    source?: string;
    component?: string;
    componentRoot?: boolean;
    children?: N[];
  };
  const box = (y: number, text: string, extra: Partial<N> = {}): N => ({
    tag: "button",
    rect: { x: 0, y, w: 120, h: 30 },
    style: { background: "#00f" },
    text,
    ...extra,
  });
  const capture = async (children: N[], opts: { prune?: boolean } = {}) => {
    const { mapSnapshot, placeSnapshots, CaptureSnapshot } = await import("../design-import.js");
    const snap = CaptureSnapshot.parse({
      version: 1,
      route: "/docs",
      viewport: { width: 1000, height: 800 },
      root: { tag: "body", rect: { x: 0, y: 0, w: 1000, h: 800 }, children },
    });
    const [at] = placeSnapshots([snap], await api.fetchElements(cfg));
    return api.importDesign(cfg, { elements: mapSnapshot(snap, { x: at?.x ?? 0, y: at?.y ?? 0 }).elements, ...opts });
  };
  const all = () => api.fetchElements(cfg);
  const doc = (id: string, title: string) =>
    api.bindApiToElement(cfg, id, { title, description: "" }, { version: "v1", changeLog: "", action: "created" });
  const docsOn = async (text: string) => (await all()).filter((e) => e.text === text).map((e) => e.apiBinding?.title ?? "-");

  it("list rows sharing one test id keep their own docs when a row is added on top", async () => {
    const row = (y: number, t: string) => box(y, t, { attrs: { testid: "row" } });
    await capture([row(0, "Alpha"), row(40, "Beta")]);
    await doc((await all()).find((e) => e.text === "Alpha")!.id, "GET /alpha");
    await capture([row(0, "Zeta"), row(40, "Alpha"), row(80, "Beta")]);
    expect(await docsOn("Alpha")).toEqual(["GET /alpha"]);
    expect(await docsOn("Zeta")).toEqual(["-"]);
  });

  it("JSX source lines that move (an edit above them) don't swap identities", async () => {
    const at = (line: number, t: string) => box(line, t, { source: `src/Form.tsx:${line}` });
    await capture([at(42, "Save"), at(45, "Cancel")]);
    await doc((await all()).find((e) => e.text === "Cancel")!.id, "POST /cancel");
    const ids = new Map((await all()).map((e) => [e.text, e.id]));
    // Three lines added at the top of the file: Save is now at 45, Cancel at 48.
    await capture([{ ...at(42, "Save"), source: "src/Form.tsx:45" }, { ...at(45, "Cancel"), source: "src/Form.tsx:48" }], { prune: true });
    expect(await docsOn("Cancel")).toEqual(["POST /cancel"]);
    expect(await docsOn("Save")).toEqual(["-"]);
    const after = new Map((await all()).map((e) => [e.text, e.id]));
    expect(after.get("Save")).toBe(ids.get("Save"));
    expect(after.get("Cancel")).toBe(ids.get("Cancel"));
  });

  it("look-alike buttons in different cards stay with their card", async () => {
    const card = (y: number, title: string): N => ({
      tag: "section",
      rect: { x: 0, y, w: 400, h: 90 },
      style: { background: "#eee" },
      attrs: { label: title },
      children: [box(y + 50, "Edit")],
    });
    await capture([card(0, "Users"), card(100, "Orgs")]);
    const edits = (await all()).filter((e) => e.text === "Edit").sort((a, b) => a.y - b.y);
    await doc(edits[0]!.id, "PATCH /users");
    await doc(edits[1]!.id, "PATCH /orgs");
    await capture([{ tag: "section", rect: { x: 0, y: 0, w: 900, h: 60 }, style: { background: "#f00" }, text: "Banner" }, card(100, "Users"), card(200, "Orgs")]);
    const after = await all();
    const parentName = (id: string | null) => after.find((e) => e.id === id)?.name;
    const byCard = Object.fromEntries(after.filter((e) => e.text === "Edit").map((e) => [parentName(e.parentId), e.apiBinding?.title]));
    expect(byCard).toEqual({ Users: "PATCH /users", Orgs: "PATCH /orgs" });
  });

  it("buttons in untagged cards follow their card when a card is added or removed", async () => {
    // No test ids anywhere: every key is positional.
    const card = (y: number, title: string): N => ({
      tag: "section",
      rect: { x: 0, y, w: 400, h: 90 },
      style: { background: "#eee" },
      children: [box(y + 10, title, { tag: "h3", rect: { x: 0, y: y + 10, w: 200, h: 30 } }), box(y + 50, "Edit")],
    });
    await capture([card(0, "Users"), card(100, "Orgs"), card(200, "Groups")]);
    const edits = (await all()).filter((e) => e.text === "Edit").sort((a, b) => a.y - b.y);
    await doc(edits[0]!.id, "PATCH /users");
    await doc(edits[1]!.id, "PATCH /orgs");
    await doc(edits[2]!.id, "PATCH /groups");
    const docsByCard = async () => {
      const els = await all();
      const title = (cardId: string | null) => els.find((e) => e.parentId === cardId && e.type !== "rectangle")?.text ?? els.find((e) => e.parentId === cardId && e.text !== "Edit")?.text;
      return Object.fromEntries(els.filter((e) => e.text === "Edit").map((e) => [title(e.parentId), e.apiBinding?.title ?? "-"]));
    };
    // Insert a card on top.
    await capture([card(0, "Zeta"), card(100, "Users"), card(200, "Orgs"), card(300, "Groups")]);
    expect(await docsByCard()).toEqual({ Zeta: "-", Users: "PATCH /users", Orgs: "PATCH /orgs", Groups: "PATCH /groups" });
    // Remove the middle card: its button's docs stay with the (now stale) draft.
    const res = await capture([card(0, "Zeta"), card(100, "Users"), card(200, "Groups")]);
    expect(res.stale.length).toBeGreaterThan(0);
    const groups = (await all()).filter((e) => e.text === "Edit" && e.apiBinding?.title === "PATCH /groups");
    expect(groups).toHaveLength(1);
    expect(groups[0]!.y).toBe(250);
  });

  it("component occurrences keep their docs when an occurrence is inserted before them", async () => {
    const product = (y: number, name: string): N => ({
      tag: "article",
      rect: { x: 0, y, w: 300, h: 90 },
      style: { background: "#fff" },
      component: "ProductCard",
      componentRoot: true,
      children: [{ tag: "h3", rect: { x: 10, y: y + 10, w: 200, h: 24 }, text: name }],
    });
    await capture([product(0, "Apple"), product(100, "Pear")]);
    const holder = async (name: string) => {
      const els = await all();
      const title = els.find((e) => e.text === name);
      return els.find((e) => e.id === title?.parentId);
    };
    await doc((await holder("Apple"))!.id, "GET /products/apple");
    await doc((await holder("Pear"))!.id, "GET /products/pear");
    await capture([product(0, "Kiwi"), product(100, "Apple"), product(200, "Pear")]);
    expect((await holder("Apple"))?.apiBinding?.title).toBe("GET /products/apple");
    expect((await holder("Pear"))?.apiBinding?.title).toBe("GET /products/pear");
    expect((await holder("Kiwi"))?.apiBinding).toBeUndefined();
  });

  it("identical siblings, one deleted and one documented, pair up in order after an insert", async () => {
    await capture([box(0, "Users", { rect: { x: 0, y: 0, w: 200, h: 30 } }), box(40, "Edit"), box(80, "Orgs", { rect: { x: 0, y: 80, w: 200, h: 30 } }), box(120, "Edit")]);
    const [usersEdit, orgsEdit] = (await all()).filter((e) => e.text === "Edit").sort((a, b) => a.y - b.y);
    await api.deleteElement(cfg, usersEdit!.id);
    await doc(orgsEdit!.id, "PATCH /orgs");
    const res = await capture(
      [box(0, "New", { rect: { x: 0, y: 0, w: 200, h: 30 } }), box(40, "Users", { rect: { x: 0, y: 40, w: 200, h: 30 } }), box(80, "Edit"), box(120, "Orgs", { rect: { x: 0, y: 120, w: 200, h: 30 } }), box(160, "Edit")],
      { prune: true },
    );
    expect(res.dismissed).toEqual([usersEdit!.id]);
    const edits = (await all()).filter((e) => e.text === "Edit");
    expect(edits.map((e) => [e.id, e.y, e.apiBinding?.title])).toEqual([[orgsEdit!.id, 160, "PATCH /orgs"]]);
  });

  it("a deleted page stays deleted, and is reported as one page", async () => {
    await capture([box(0, "A"), box(40, "B")]);
    const frame = (await all()).find((e) => e.origin?.key === "page");
    await api.deleteElement(cfg, frame!.id); // cascades to the whole page
    const res = await capture([box(0, "A"), box(40, "B"), box(80, "New")]);
    expect(res.dismissedPages).toEqual(["/docs · 1000x800"]);
    expect(res.created).toEqual([]);
    expect(await all()).toEqual([]);
  });

  it("ignores a dismissal that a live element contradicts (restored by git or a checkpoint)", async () => {
    await capture([box(0, "Alpha"), box(40, "Beta")]);
    const beta = (await all()).find((e) => e.text === "Beta")!;
    await doc(beta.id, "GET /beta");
    const file = readFileSync(join(root, `.forward/design/${beta.id}.json`), "utf8");
    await api.deleteElement(cfg, beta.id);
    writeFileSync(join(root, `.forward/design/${beta.id}.json`), file); // `git checkout -- …`
    const res = await capture([box(0, "Banner", { rect: { x: 0, y: 0, w: 900, h: 30 } }), box(40, "Alpha"), box(80, "Beta")]);
    expect(res.dismissed).toEqual([]);
    expect(await docsOn("Beta")).toEqual(["GET /beta"]);
    expect(existsSync(join(root, `.forward/dismissed/${beta.id}.json`))).toBe(false);
  });

  it("restoring a checkpoint clears the dismissals of what it brings back", async () => {
    await capture([box(0, "Alpha")]);
    const alpha = (await all()).find((e) => e.text === "Alpha")!;
    const cp = await api.createCheckpoint(cfg, { title: "before" } as never);
    await api.deleteElement(cfg, alpha.id);
    expect(existsSync(join(root, `.forward/dismissed/${alpha.id}.json`))).toBe(true);
    await api.restoreCheckpoint(cfg, (cp as { id: string }).id);
    expect(existsSync(join(root, `.forward/dismissed/${alpha.id}.json`))).toBe(false);
  });

  it("an adopted draft is left alone, not duplicated, after the page shifts", async () => {
    await capture([box(0, "Alpha"), box(40, "Beta")]);
    const beta = (await all()).find((e) => e.text === "Beta")!;
    const { origin: _o, apiBinding: _b, ...adopted } = beta;
    await api.saveElement(cfg, adopted);
    const res = await capture([box(0, "Banner", { rect: { x: 0, y: 0, w: 900, h: 30 } }), box(40, "Alpha"), box(80, "Beta")]);
    expect(res.skipped).toEqual([beta.id]);
    expect((await all()).filter((e) => e.text === "Beta")).toHaveLength(1);
  });

  it("an instance whose master was deleted becomes a plain box", async () => {
    const tile = (y: number, t: string) => box(y, t, { component: "Tile", componentRoot: true });
    await capture([tile(0, "A"), tile(40, "B")]);
    const master = (await all()).find((e) => e.type === "component")!;
    await api.deleteElement(cfg, master.id);
    await capture([tile(0, "A"), tile(40, "B")]);
    const b = (await all()).find((e) => e.text === "B");
    expect(b?.type).toBe("rectangle");
    expect(b?.componentId).toBeUndefined();
  });
});

describe("image assets", () => {
  // A 1×1 PNG.
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const pngBytes = () => Uint8Array.from(Buffer.from(PNG, "base64"));
  const fill = (asset: string) => ({ asset, fit: "cover" as const, naturalWidth: 1, naturalHeight: 1, alt: "" });

  it("stores an image content-addressed, sniffs its type and is idempotent", async () => {
    const a = await api.uploadAsset(cfg, pngBytes());
    expect(a.name).toMatch(/^[a-f0-9]{64}\.png$/);
    expect(a).toMatchObject({ mime: "image/png", width: 1, height: 1 });
    const b = await api.uploadAsset(cfg, pngBytes());
    expect(b.name).toBe(a.name);
    expect(readdirSync(join(root, ".forward", "assets"))).toEqual([a.name]);
    expect(readFileSync(join(root, ".forward", ".gitattributes"), "utf8")).toContain("assets/** binary");
    const back = await api.fetchAsset(cfg, a.name);
    expect(back.data).toBe(PNG);
    expect(back.mime).toBe("image/png");
  });

  it("refuses SVG, unknown bytes, oversized images and path tricks", async () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    await expect(api.uploadAsset(cfg, svg)).rejects.toThrow(/SVG is not accepted/);
    await expect(api.uploadAsset(cfg, new Uint8Array(6 * 1024 * 1024))).rejects.toThrow(/limit/);
    await expect(api.fetchAsset(cfg, "../forward.json")).rejects.toThrow(/Not an asset name/);
    await expect(api.fetchAsset(cfg, `${"0".repeat(64)}.png`)).rejects.toThrow(/No asset/);
  });

  it("keeps an image fill through saveElement and a checkpoint restore", async () => {
    const { name } = await api.uploadAsset(cfg, pngBytes());
    await api.saveElement(cfg, el("hero", { style: { radius: 8, image: fill(name) } }));
    const cp = await api.createCheckpoint(cfg, { title: "with image", description: "", tag: "checkpoint" });
    await api.saveElement(cfg, el("hero"));
    await api.restoreCheckpoint(cfg, cp.id);
    const [hero] = await api.fetchElements(cfg);
    expect(hero?.style?.image?.asset).toBe(name);
  });

  it("prunes only assets no element or checkpoint references", async () => {
    const used = (await api.uploadAsset(cfg, pngBytes())).name;
    await api.saveElement(cfg, el("hero", { style: { image: fill(used) } }));
    // A GIF header is enough for the sniffer: an unreferenced second asset.
    const gif = Uint8Array.from([...Buffer.from("GIF89a"), 1, 0, 1, 0, 0, 0, 0, 0x3b]);
    const unused = (await api.uploadAsset(cfg, gif)).name;
    expect((await api.pruneAssets(cfg, { dryRun: true })).removed).toEqual([unused]);
    expect(readdirSync(join(root, ".forward", "assets"))).toHaveLength(2);

    // Kept alive by a checkpoint after the element drops it.
    await api.createCheckpoint(cfg, { title: "keep", description: "", tag: "checkpoint" });
    await api.saveElement(cfg, el("hero"));
    const out = await api.pruneAssets(cfg);
    expect(out.removed).toEqual([unused]);
    expect(readdirSync(join(root, ".forward", "assets"))).toEqual([used]);
  });

  it("validate warns on a missing or unused asset and errors on a tampered one", async () => {
    const { name } = await api.uploadAsset(cfg, pngBytes());
    const missing = `${"a".repeat(64)}.png`;
    await api.saveElement(cfg, el("hero", { style: { image: fill(missing) } }));
    const issues = validateRepo(root);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ level: "warning", message: expect.stringContaining(`"${missing}" not found`) }),
        expect.objectContaining({ level: "warning", file: `.forward/assets/${name}`, message: expect.stringContaining("Unused") }),
      ]),
    );
    expect(issues.some((i) => i.level === "error")).toBe(false);

    const bytes = pngBytes();
    bytes[bytes.length - 1] = 0;
    writeFileSync(join(root, ".forward", "assets", name), bytes);
    expect(validateRepo(root)).toEqual(
      expect.arrayContaining([expect.objectContaining({ level: "error", message: expect.stringContaining("hash") })]),
    );
  });

  it("reports image changes in the PR digest and skips image bytes when materializing a ref", async () => {
    const { name } = await api.uploadAsset(cfg, pngBytes());
    const before = loadBundle(root, { timeline: false });
    await api.saveElement(cfg, el("hero", { name: "Hero", style: { image: fill(name) } }));
    const diff = diffProjects(before, loadBundle(root, { timeline: false }));
    expect(diff.images).toEqual([{ element: "Hero (hero)", change: "added" }]);
    expect(renderDiffMarkdown(diff)).toContain("image added");

    git("init", "-q");
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.com");
    git("add", ".");
    git("commit", "-qm", "seed");
    const at = checkoutForwardAt(root, "HEAD")!;
    try {
      expect(existsSync(join(at, ".forward", "design", "hero.json"))).toBe(true);
      expect(existsSync(join(at, ".forward", "assets"))).toBe(false);
    } finally {
      rmSync(at, { recursive: true, force: true });
    }
  });
});
