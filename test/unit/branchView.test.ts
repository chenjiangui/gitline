import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

const ROOT = path.resolve(__dirname, "../../..");
const media = (name: string): string => path.join(ROOT, "media", "webview", name);

type Leaf = { type: "leaf"; name: string; path: string; entry: { label: string } };
type Folder = { type: "folder"; name: string; path: string; count: number; children: Node[] };
type Node = Leaf | Folder;

/** Load branchTree.js in a vm sandbox (it only touches the DOM inside createBranchTree). */
function loadBuilder(): (entries: { label: string }[]) => Node[] {
  const context = vm.createContext({
    document: { getElementById: () => null },
    window: {},
  });
  vm.runInContext(fs.readFileSync(media("branchTree.js"), "utf8"), context);
  const win = (context as unknown as { window: { GV: { buildBranchTree: (e: { label: string }[]) => Node[] } } }).window;
  return win.GV.buildBranchTree;
}

/** "name(count)" for folders, "name" for leaves, children indented — easy to read in a failure diff. */
function outline(nodes: Node[], depth = 0): string[] {
  const pad = "  ".repeat(depth);
  // Array.from: the nodes come from a vm realm, whose arrays fail deepStrictEqual's prototype check.
  return Array.from(nodes).flatMap((n) =>
    n.type === "folder" ? [`${pad}${n.name}(${n.count})`, ...outline(n.children, depth + 1)] : [`${pad}${n.name}`],
  );
}

describe("buildBranchTree (branch sidebar tree mode)", () => {
  const build = loadBuilder();

  it("nests by slash segment, folders first, and counts branches per folder", () => {
    const tree = build([
      { label: "main" },
      { label: "feature/checkout" },
      { label: "feature/search" },
      { label: "fix/cart-total" },
      { label: "feature/search/filters" },
    ]);
    assert.deepStrictEqual(outline(tree), [
      "feature(3)",
      "  search(1)",
      "    filters",
      "  checkout",
      "  search",
      "fix(1)",
      "  cart-total",
      "main",
    ]);
  });

  it("compacts a single-child folder chain into one row, keeping the full path", () => {
    const [folder] = build([{ label: "release/2026/01" }, { label: "release/2026/02" }]) as Folder[];
    assert.strictEqual(folder.name, "release/2026");
    assert.strictEqual(folder.path, "release/2026");
    assert.strictEqual(folder.count, 2);
    assert.deepStrictEqual(outline([folder]), ["release/2026(2)", "  01", "  02"]);
  });

  it("keeps the entry on the leaf, so the full rev survives for selection and menus", () => {
    const entries = [{ label: "feature/login" }];
    const [folder] = build(entries) as Folder[];
    const [leaf] = folder.children as Leaf[];
    assert.strictEqual(leaf.type, "leaf");
    assert.strictEqual(leaf.name, "login");
    assert.strictEqual(leaf.path, "feature/login");
    assert.strictEqual(leaf.entry, entries[0]);
  });

  it("leaves slash-free names flat and handles an empty list", () => {
    const tree = build([{ label: "main" }, { label: "dev" }]);
    assert.deepStrictEqual(outline(tree), ["dev", "main"]);
    assert.ok(tree.every((n) => n.type === "leaf"));
    assert.strictEqual(build([]).length, 0);
  });

  it("is wired end to end: toggle button, host persistence and prefs", () => {
    const branchTree = fs.readFileSync(media("branchTree.js"), "utf8");
    assert.ok(branchTree.includes('getElementById("btn-branch-view")'));
    assert.ok(branchTree.includes('"setBranchView"'));
    assert.ok(branchTree.includes('S.branchView === "tree"'));
    const main = fs.readFileSync(media("main.js"), "utf8");
    assert.ok(main.includes("branchView"), "main.js keeps branchView in state");
    const host = fs.readFileSync(path.join(ROOT, "src", "panelWebview.ts"), "utf8");
    assert.ok(host.includes("gitline.branchView"));
    assert.ok(host.includes('"setBranchView"'));
    const shell = fs.readFileSync(path.join(ROOT, "src", "commitGraphView.ts"), "utf8");
    assert.ok(shell.includes('id="btn-branch-view"'));
  });
});
