// 多仓库工作区状态聚合与限流缓存：优先消费内置 Git 扩展状态，未覆盖仓库按并发上限异步兜底刷新。
import * as path from "path";
import type { RepoWorkingSummary } from "./types";

/** 统计单个仓库的未提交更改总数（暂存 + 修改 + 未跟踪 + 冲突）。 */
export function dirtyCount(w?: RepoWorkingSummary | null): number {
  if (!w) return 0;
  return (w.staged || 0) + (w.modified || 0) + (w.untracked || 0) + (w.conflicted || 0);
}

/** 判断两份工作区状态摘要是否完全一致，用于避免无效刷新推送。 */
export function sameWorkingSummary(a?: RepoWorkingSummary | null, b?: RepoWorkingSummary | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.staged === b.staged &&
    a.modified === b.modified &&
    a.untracked === b.untracked &&
    a.conflicted === b.conflicted
  );
}

/** vscode.git Status 枚举中未跟踪与忽略文件的数值（参见 vscode.git API）。 */
const GIT_STATUS_UNTRACKED = 7;
const GIT_STATUS_IGNORED = 8;

export type BuiltInGitStateLike = {
  HEAD?: unknown;
  indexChanges?: readonly { status?: number }[];
  workingTreeChanges?: readonly { status?: number }[];
  mergeChanges?: readonly unknown[];
};

/**
 * 将内置 `vscode.git` 扩展的 `RepositoryState` 转换为轻量的工作区摘要。
 * `ready` 为 false 表示扩展仍在冷启动初始化（HEAD 尚未就绪且变更全空），调用方可用 CLI 兜底检查一次。
 */
export function summarizeBuiltInGitState(
  state?: BuiltInGitStateLike,
): { summary: RepoWorkingSummary; ready: boolean } {
  const staged = state?.indexChanges?.length ?? 0;
  const conflicted = state?.mergeChanges?.length ?? 0;
  let untracked = 0;
  let modified = 0;
  for (const ch of state?.workingTreeChanges ?? []) {
    if (ch?.status === GIT_STATUS_UNTRACKED) {
      untracked += 1;
    } else if (ch?.status !== GIT_STATUS_IGNORED) {
      modified += 1;
    }
  }
  const summary: RepoWorkingSummary = { staged, modified, untracked, conflicted };
  const ready = Boolean(state && (state.HEAD !== undefined || dirtyCount(summary) > 0));
  return { summary, ready };
}

/** 按最大并发数执行异步任务，避免仓库数量较多时同时拉起大量 git 子进程。 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const count = items.length;
  if (count === 0) return [];
  const cap = Math.max(1, Math.floor(limit) || 1);
  const results = new Array<R>(count);
  let next = 0;

  const worker = async (): Promise<void> => {
    while (next < count) {
      const idx = next++;
      results[idx] = await fn(items[idx]);
    }
  };

  const workers = Array.from({ length: Math.min(cap, count) }, () => worker());
  await Promise.all(workers);
  return results;
}

export type RepoStatusSource = "git-ext" | "git-cli";

type CacheEntry = {
  summary: RepoWorkingSummary;
  updatedAt: number;
  source: RepoStatusSource;
};

export type RefreshUncoveredOptions = {
  builtIn: ReadonlyMap<string, RepoWorkingSummary>;
  fetchCli: (root: string) => Promise<RepoWorkingSummary>;
  force?: boolean;
  ttlMs?: number;
  concurrency?: number;
  now?: number;
};

/**
 * 内存级多仓库状态缓存：
 * - `git-ext` 来源由扩展事件驱动更新，直接复用零开销；
 * - 未被 `vscode.git` 覆盖的仓库（如外部最近仓库或深层扫描仓库）通过受限并发的 `fetchCli` 刷新。
 */
export class RepoStatusCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<RepoWorkingSummary | null>>();
  private readonly identity: (root: string) => string;

  constructor(identity: (root: string) => string = (p) => path.resolve(p)) {
    this.identity = identity;
  }

  get(root: string): RepoWorkingSummary | undefined {
    return this.entries.get(this.identity(root))?.summary;
  }

  getFresh(root: string, ttlMs: number, now = Date.now()): RepoWorkingSummary | undefined {
    const entry = this.entries.get(this.identity(root));
    if (!entry) return undefined;
    if (entry.source === "git-ext") return entry.summary;
    return now - entry.updatedAt < ttlMs ? entry.summary : undefined;
  }

  set(root: string, summary: RepoWorkingSummary, source: RepoStatusSource, now = Date.now()): boolean {
    const id = this.identity(root);
    const prev = this.entries.get(id);
    const changed = !prev || !sameWorkingSummary(prev.summary, summary);
    this.entries.set(id, { summary, updatedAt: now, source });
    return changed;
  }

  invalidate(root?: string): void {
    if (root === undefined) {
      this.entries.clear();
      return;
    }
    this.entries.delete(this.identity(root));
  }

  /** 将内置 Git 扩展的状态批量写入缓存，返回是否有任一仓库状态发生变化。 */
  applyBuiltIn(builtIn: ReadonlyMap<string, RepoWorkingSummary>, now = Date.now()): boolean {
    let changed = false;
    for (const [root, summary] of builtIn.entries()) {
      if (this.set(root, summary, "git-ext", now)) {
        changed = true;
      }
    }
    return changed;
  }

  /** 按给定路径列表导出当前缓存快照（键为传入的原始路径字符串）。 */
  snapshot(roots: readonly string[]): Record<string, RepoWorkingSummary> {
    const out: Record<string, RepoWorkingSummary> = {};
    for (const r of roots) {
      const s = this.get(r);
      if (s) out[r] = s;
    }
    return out;
  }

  /**
   * 同步覆盖 `builtIn` 中的仓库，并对未覆盖且缓存过期（或 `force`）的仓库并发兜底查询。
   * 同一仓库的并发刷新会共享同一次 in-flight 请求。
   */
  async refreshUncovered(
    roots: readonly string[],
    opts: RefreshUncoveredOptions,
  ): Promise<{ statuses: Record<string, RepoWorkingSummary>; changed: boolean }> {
    const now = opts.now ?? Date.now();
    const ttlMs = opts.ttlMs ?? 5000;
    const concurrency = opts.concurrency ?? 3;
    let changed = false;

    const builtInById = new Map<string, RepoWorkingSummary>();
    for (const [r, s] of opts.builtIn.entries()) {
      builtInById.set(this.identity(r), s);
    }

    const toFetch: { root: string; id: string }[] = [];
    const seenIds = new Set<string>();
    for (const r of roots) {
      const id = this.identity(r);
      const extSummary = builtInById.get(id);
      if (extSummary) {
        if (this.set(r, extSummary, "git-ext", now)) changed = true;
        continue;
      }
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      if (!opts.force && this.getFresh(r, ttlMs, now)) continue;
      toFetch.push({ root: r, id });
    }

    await mapWithConcurrency(toFetch, concurrency, async ({ root, id }) => {
      let pending = this.inFlight.get(id);
      if (!pending) {
        pending = opts
          .fetchCli(root)
          .then((summary) => {
            if (this.set(root, summary, "git-cli", opts.now ?? Date.now())) changed = true;
            return summary;
          })
          .catch(() => null)
          .finally(() => {
            if (this.inFlight.get(id) === pending) this.inFlight.delete(id);
          });
        this.inFlight.set(id, pending);
      }
      await pending;
    });

    return { statuses: this.snapshot(roots), changed };
  }
}
