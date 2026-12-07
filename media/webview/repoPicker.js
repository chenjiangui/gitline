// 多仓库选择器的纯计算辅助函数（未提交更改计数、分组置顶、顶栏徽标与轮流切换），支持在 Node 单元测试中直接引入。
(function (GV) {
  "use strict";

  function dirtyCount(w) {
    if (!w || typeof w !== "object") return 0;
    return (w.staged || 0) + (w.modified || 0) + (w.untracked || 0) + (w.conflicted || 0);
  }

  function hasConflicts(w) {
    return !!(w && w.conflicted > 0);
  }

  /** 菜单行右侧的紧凑状态文本：存在冲突时优先标出警告符号。 */
  function formatDirtyBadgeText(w) {
    var total = dirtyCount(w);
    if (!total) return "";
    if (hasConflicts(w)) return "⚠ " + total;
    return String(total);
  }

  /** 悬停提示中的未提交更改明细（如 "1 staged · 2 modified · 1 untracked"）。 */
  function formatDirtyBreakdown(w, UI) {
    if (!w) return "";
    var ui = UI || {};
    var fmt = function (tmpl, fallback, n) {
      return (tmpl || fallback).replace("{0}", String(n));
    };
    var parts = [];
    if (w.conflicted) parts.push(fmt(ui.repoWorkingConflicted, "{0} conflicted", w.conflicted));
    if (w.staged) parts.push(fmt(ui.repoWorkingStaged, "{0} staged", w.staged));
    if (w.modified) parts.push(fmt(ui.repoWorkingModified, "{0} modified", w.modified));
    if (w.untracked) parts.push(fmt(ui.repoWorkingUntracked, "{0} untracked", w.untracked));
    return parts.join(" · ");
  }

  /** 将仓库列表分为：有未提交更改（置顶）、干净的工作区仓库、干净的最近仓库。 */
  function splitRepoSections(items) {
    var list = Array.isArray(items) ? items : [];
    var dirty = [];
    var workspace = [];
    var recent = [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (!it) continue;
      if (dirtyCount(it.working) > 0) dirty.push(it);
      else if (it.group === "recent") recent.push(it);
      else workspace.push(it);
    }
    return { dirty: dirty, workspace: workspace, recent: recent };
  }

  /** 过滤出除当前选中仓库之外、仍有未提交更改的仓库列表。 */
  function otherDirtyRepos(items, selectedRepo) {
    var list = Array.isArray(items) ? items : [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (!it || it.path === selectedRepo) continue;
      if (dirtyCount(it.working) > 0) out.push(it);
    }
    return out;
  }

  /** 从当前仓库之后轮流查找下一个有未提交更改的仓库（若到末尾则回绕到首个）。 */
  function nextDirtyRepo(items, selectedRepo) {
    var list = Array.isArray(items) ? items : [];
    var curIdx = -1;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].path === selectedRepo) {
        curIdx = i;
        break;
      }
    }
    var n = list.length;
    for (var step = 1; step <= n; step++) {
      var cand = list[(curIdx + step) % n];
      if (cand && cand.path !== selectedRepo && dirtyCount(cand.working) > 0) {
        return cand;
      }
    }
    return null;
  }

  /** 将收到的 `{ path: working }` 状态映射合并进 `repoItems`（返回新数组，不原地修改）。 */
  function mergeRepoStatuses(items, statuses) {
    var list = Array.isArray(items) ? items : [];
    var map = statuses && typeof statuses === "object" ? statuses : {};
    return list.map(function (it) {
      if (!it) return it;
      if (Object.prototype.hasOwnProperty.call(map, it.path)) {
        return Object.assign({}, it, { working: map[it.path] });
      }
      return it;
    });
  }

  GV.repoPicker = {
    dirtyCount: dirtyCount,
    hasConflicts: hasConflicts,
    formatDirtyBadgeText: formatDirtyBadgeText,
    formatDirtyBreakdown: formatDirtyBreakdown,
    splitRepoSections: splitRepoSections,
    otherDirtyRepos: otherDirtyRepos,
    nextDirtyRepo: nextDirtyRepo,
    mergeRepoStatuses: mergeRepoStatuses,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = GV.repoPicker;
})(typeof window !== "undefined" ? (window.GV = window.GV || {}) : {});
