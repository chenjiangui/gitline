import * as path from "path";
import * as vscode from "vscode";
import { summarizeBuiltInGitState, type BuiltInGitStateLike } from "./repoStatus";
import type { RepoWorkingSummary } from "./types";

/** Minimal typing for the built-in `vscode.git` extension API (version 1). */
type GitRepositoryState = BuiltInGitStateLike & {
  onDidChange?: vscode.Event<void>;
};
type GitRepositoryRef = {
  rootUri: vscode.Uri;
  state?: GitRepositoryState;
};
type GitApiV1 = {
  repositories: GitRepositoryRef[];
  onDidOpenRepository?: vscode.Event<GitRepositoryRef>;
  onDidCloseRepository?: vscode.Event<GitRepositoryRef>;
};
type GitExtensionExports = { getAPI(version: 1): GitApiV1 };

async function getBuiltInGitApi(): Promise<GitApiV1 | null> {
  const ext = vscode.extensions.getExtension<GitExtensionExports>("vscode.git");
  if (!ext) {
    return null;
  }
  try {
    if (!ext.isActive) {
      await ext.activate();
    }
    return ext.exports?.getAPI?.(1) ?? null;
  } catch {
    return null;
  }
}

/**
 * Uses the built-in Git extension so we find the same repo GitLens/SCM uses,
 * even when the workspace folder is not the git root.
 */
export async function tryRootFromBuiltInGit(): Promise<string | null> {
  const ext = vscode.extensions.getExtension<GitExtensionExports>("vscode.git");
  if (!ext) {
    return null;
  }
  try {
    if (!ext.isActive) {
      await ext.activate();
    }
    const api = ext.exports?.getAPI?.(1);
    const repos = api?.repositories ?? [];
    if (repos.length === 0) {
      return null;
    }
    const active = vscode.window.activeTextEditor?.document.uri;
    if (active?.scheme === "file") {
      const norm = path.normalize(active.fsPath);
      for (const r of repos) {
        const root = path.normalize(r.rootUri.fsPath);
        if (norm === root || norm.startsWith(root + path.sep)) {
          return root;
        }
      }
      // The active file is in no repository the Git extension knows (yet — it discovers them
      // asynchronously). Don't answer with some other repository; let the caller ask git about
      // the file itself.
      return null;
    }
    return path.normalize(repos[0].rootUri.fsPath);
  } catch {
    return null;
  }
}

/**
 * All repo roots the built-in Git extension currently knows about (normalized).
 * Used to build the multi-repo picker so gitline lists the same repos as SCM.
 */
export async function listRootsFromBuiltInGit(): Promise<string[]> {
  const api = await getBuiltInGitApi();
  if (!api) return [];
  try {
    const repos = api.repositories ?? [];
    return repos.map((r) => path.normalize(r.rootUri.fsPath));
  } catch {
    return [];
  }
}

/**
 * 从内置 `vscode.git` 扩展读取所有已托管仓库的工作区未提交状态（纯内存读取，不拉起子进程）。
 * 若某仓库仍在冷启动初始化中（HEAD 尚未就绪且变更列表全空），则暂不列入以便交由兜底查询。
 */
export async function readBuiltInGitWorkingStates(): Promise<Map<string, RepoWorkingSummary>> {
  const out = new Map<string, RepoWorkingSummary>();
  const api = await getBuiltInGitApi();
  if (!api) return out;
  try {
    for (const repo of api.repositories ?? []) {
      const { summary, ready } = summarizeBuiltInGitState(repo.state);
      if (ready) {
        out.set(path.normalize(repo.rootUri.fsPath), summary);
      }
    }
  } catch {
    // 忽略内置扩展瞬时状态读取异常，由兜底路径处理
  }
  return out;
}

/**
 * 订阅内置 `vscode.git` 扩展中所有仓库（含后续打开/关闭的仓库）的变更事件。
 * 当任一仓库的文件暂存、修改或提交状态变化时触发 `onChange`。
 */
export async function watchBuiltInGitChanges(onChange: () => void): Promise<vscode.Disposable> {
  const api = await getBuiltInGitApi();
  if (!api) {
    return new vscode.Disposable(() => {});
  }
  const repoListeners = new Map<GitRepositoryRef, vscode.Disposable>();
  const attach = (repo: GitRepositoryRef): void => {
    if (repoListeners.has(repo) || !repo.state?.onDidChange) return;
    repoListeners.set(
      repo,
      repo.state.onDidChange(() => {
        onChange();
      }),
    );
  };
  const detach = (repo: GitRepositoryRef): void => {
    const sub = repoListeners.get(repo);
    if (sub) {
      sub.dispose();
      repoListeners.delete(repo);
    }
  };

  for (const repo of api.repositories ?? []) {
    attach(repo);
  }
  const subs: vscode.Disposable[] = [];
  if (api.onDidOpenRepository) {
    subs.push(
      api.onDidOpenRepository((repo) => {
        attach(repo);
        onChange();
      }),
    );
  }
  if (api.onDidCloseRepository) {
    subs.push(
      api.onDidCloseRepository((repo) => {
        detach(repo);
        onChange();
      }),
    );
  }

  return new vscode.Disposable(() => {
    for (const s of subs) s.dispose();
    for (const s of repoListeners.values()) s.dispose();
    repoListeners.clear();
  });
}
