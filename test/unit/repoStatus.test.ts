import * as assert from "assert";
import * as path from "path";
import {
  RepoStatusCache,
  dirtyCount,
  mapWithConcurrency,
  sameWorkingSummary,
  summarizeBuiltInGitState,
} from "../../src/repoStatus";
import type { RepoWorkingSummary } from "../../src/types";

/* eslint-disable @typescript-eslint/no-require-imports */
const repoPicker = require(path.resolve(__dirname, "../../../media/webview/repoPicker.js")) as {
  dirtyCount: (w?: RepoWorkingSummary | null) => number;
  hasConflicts: (w?: RepoWorkingSummary | null) => boolean;
  formatDirtyBadgeText: (w?: RepoWorkingSummary | null) => string;
  formatDirtyBreakdown: (w?: RepoWorkingSummary | null, ui?: Record<string, string>) => string;
  splitRepoSections: <T extends { path: string; group?: string; working?: RepoWorkingSummary }>(
    items: T[],
  ) => { dirty: T[]; workspace: T[]; recent: T[] };
  otherDirtyRepos: <T extends { path: string; working?: RepoWorkingSummary }>(items: T[], selectedRepo: string) => T[];
  nextDirtyRepo: <T extends { path: string; working?: RepoWorkingSummary }>(items: T[], selectedRepo: string) => T | null;
  mergeRepoStatuses: <T extends { path: string; working?: RepoWorkingSummary }>(
    items: T[],
    statuses: Record<string, RepoWorkingSummary>,
  ) => T[];
};
/* eslint-enable @typescript-eslint/no-require-imports */

describe("repoStatus (多仓库状态聚合与限流缓存)", () => {
  it("正确计算未提交变更数并比较摘要一致性", () => {
    assert.strictEqual(dirtyCount(undefined), 0);
    assert.strictEqual(dirtyCount({ staged: 1, modified: 2, untracked: 3, conflicted: 1 }), 7);
    assert.strictEqual(sameWorkingSummary(undefined, null), true);
    assert.strictEqual(sameWorkingSummary({ staged: 1, modified: 0, untracked: 0, conflicted: 0 }, null), false);
    assert.strictEqual(
      sameWorkingSummary(
        { staged: 1, modified: 2, untracked: 0, conflicted: 0 },
        { staged: 1, modified: 2, untracked: 0, conflicted: 0 },
      ),
      true,
    );
  });

  it("解析 vscode.git 状态：区分暂存/修改/未跟踪/冲突并过滤 IGNORED", () => {
    const { summary, ready } = summarizeBuiltInGitState({
      HEAD: { name: "main" },
      indexChanges: [{ status: 0 }, { status: 1 }],
      workingTreeChanges: [{ status: 5 }, { status: 7 }, { status: 8 }, { status: 6 }],
      mergeChanges: [{ status: 17 }],
    });
    assert.strictEqual(ready, true);
    assert.deepStrictEqual(summary, { staged: 2, modified: 2, untracked: 1, conflicted: 1 });
  });

  it("vscode.git 冷启动尚未就绪（无 HEAD 且无变更）时标记 ready=false，有变更或有 HEAD 时标记 ready=true", () => {
    const cold = summarizeBuiltInGitState({
      HEAD: undefined,
      indexChanges: [],
      workingTreeChanges: [],
      mergeChanges: [],
    });
    assert.strictEqual(cold.ready, false);

    const hasChangesBeforeHead = summarizeBuiltInGitState({
      HEAD: undefined,
      indexChanges: [],
      workingTreeChanges: [{ status: 7 }],
      mergeChanges: [],
    });
    assert.strictEqual(hasChangesBeforeHead.ready, true);
  });

  it("mapWithConcurrency 严格限制并发峰值并保持结果顺序", async () => {
    let active = 0;
    let peak = 0;
    const out = await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;
      return n * 10;
    });
    assert.ok(peak <= 3 && peak >= 2, `peak concurrency was ${peak}`);
    assert.deepStrictEqual(out, [10, 20, 30, 40, 50, 60, 70]);
    assert.deepStrictEqual(await mapWithConcurrency([], 3, async () => 1), []);
  });

  it("RepoStatusCache 优先复用内置扩展状态，未覆盖仓库按 TTL 与并发去重兜底刷新", async () => {
    const cache = new RepoStatusCache((p) => path.resolve(p).toLowerCase());
    const rExt = path.resolve("/repos/ext");
    const rCli = path.resolve("/repos/cli");
    const rFail = path.resolve("/repos/fail");

    const builtIn = new Map<string, RepoWorkingSummary>([
      [rExt, { staged: 1, modified: 0, untracked: 0, conflicted: 0 }],
    ]);
    let cliCalls = 0;
    const fetchCli = async (root: string): Promise<RepoWorkingSummary> => {
      cliCalls += 1;
      if (root === rFail) throw new Error("git failed");
      await new Promise((r) => setTimeout(r, 10));
      return { staged: 0, modified: 2, untracked: 1, conflicted: 0 };
    };

    // 首次并发调用：rExt 不触发 CLI，rCli 去重后只触发一次 CLI，rFail 触发一次但失败不影响其他仓库
    const [res1, res2] = await Promise.all([
      cache.refreshUncovered([rExt, rCli, rFail], { builtIn, fetchCli, ttlMs: 5000, now: 1000 }),
      cache.refreshUncovered([rExt, rCli], { builtIn, fetchCli, ttlMs: 5000, now: 1000 }),
    ]);
    assert.strictEqual(cliCalls, 2);
    assert.strictEqual(res1.changed, true);
    assert.deepStrictEqual(res1.statuses[rExt], { staged: 1, modified: 0, untracked: 0, conflicted: 0 });
    assert.deepStrictEqual(res1.statuses[rCli], { staged: 0, modified: 2, untracked: 1, conflicted: 0 });
    assert.strictEqual(res2.statuses[rFail], undefined);

    // TTL 内再次非强制刷新：命中缓存，不再拉起 CLI
    const resCached = await cache.refreshUncovered([rExt, rCli], { builtIn, fetchCli, ttlMs: 5000, now: 3000 });
    assert.strictEqual(cliCalls, 2);
    assert.strictEqual(resCached.changed, false);

    // 超过 TTL 或 force=true：仅对非 builtIn 仓库重新拉起 CLI
    await cache.refreshUncovered([rExt, rCli], { builtIn, fetchCli, ttlMs: 5000, now: 7000 });
    assert.strictEqual(cliCalls, 3);
    await cache.refreshUncovered([rExt, rCli], { builtIn, fetchCli, force: true, ttlMs: 5000, now: 7100 });
    assert.strictEqual(cliCalls, 4);
  });
});

describe("webview repoPicker (顶栏提示与多仓库分组筛选)", () => {
  const clean: RepoWorkingSummary = { staged: 0, modified: 0, untracked: 0, conflicted: 0 };
  const dirtyA: RepoWorkingSummary = { staged: 1, modified: 2, untracked: 0, conflicted: 0 };
  const conflictedB: RepoWorkingSummary = { staged: 0, modified: 1, untracked: 0, conflicted: 2 };

  it("正确格式化徽标数量与明细提示", () => {
    assert.strictEqual(repoPicker.dirtyCount(clean), 0);
    assert.strictEqual(repoPicker.dirtyCount(dirtyA), 3);
    assert.strictEqual(repoPicker.formatDirtyBadgeText(clean), "");
    assert.strictEqual(repoPicker.formatDirtyBadgeText(dirtyA), "3");
    assert.strictEqual(repoPicker.formatDirtyBadgeText(conflictedB), "⚠ 3");
    assert.strictEqual(
      repoPicker.formatDirtyBreakdown(dirtyA),
      "1 staged · 2 modified",
    );
    assert.strictEqual(
      repoPicker.formatDirtyBreakdown(conflictedB, {
        repoWorkingConflicted: "冲突 {0}",
        repoWorkingModified: "修改 {0}",
      }),
      "冲突 2 · 修改 1",
    );
  });

  it("将有未提交更改的仓库置顶分组，并保留工作区与最近仓库", () => {
    const items = [
      { path: "/ws/clean1", group: "workspace", working: clean },
      { path: "/ws/dirty1", group: "workspace", working: dirtyA },
      { path: "/rc/clean2", group: "recent" },
      { path: "/rc/dirty2", group: "recent", working: conflictedB },
    ];
    const parts = repoPicker.splitRepoSections(items);
    assert.deepStrictEqual(parts.dirty.map((i) => i.path), ["/ws/dirty1", "/rc/dirty2"]);
    assert.deepStrictEqual(parts.workspace.map((i) => i.path), ["/ws/clean1"]);
    assert.deepStrictEqual(parts.recent.map((i) => i.path), ["/rc/clean2"]);
  });

  it("排除当前仓库后统计其他脏仓库，并支持轮流切换", () => {
    const items = [
      { path: "/a", working: dirtyA },
      { path: "/b", working: clean },
      { path: "/c", working: conflictedB },
      { path: "/d", working: { staged: 0, modified: 0, untracked: 1, conflicted: 0 } },
    ];
    assert.deepStrictEqual(repoPicker.otherDirtyRepos(items, "/a").map((i) => i.path), ["/c", "/d"]);
    assert.strictEqual(repoPicker.nextDirtyRepo(items, "/a")?.path, "/c");
    assert.strictEqual(repoPicker.nextDirtyRepo(items, "/c")?.path, "/d");
    assert.strictEqual(repoPicker.nextDirtyRepo(items, "/d")?.path, "/a");
    assert.strictEqual(repoPicker.nextDirtyRepo([{ path: "/a", working: dirtyA }], "/a"), null);
  });

  it("不可变合并 repoStatuses 更新", () => {
    const items = [
      { path: "/a", working: clean },
      { path: "/b" },
    ];
    const merged = repoPicker.mergeRepoStatuses(items, { "/b": dirtyA });
    assert.strictEqual(items[1].working, undefined);
    assert.deepStrictEqual(merged[1].working, dirtyA);
    assert.deepStrictEqual(merged[0].working, clean);
  });
});
