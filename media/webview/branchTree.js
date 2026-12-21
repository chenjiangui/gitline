// Left sidebar: HEAD row, local branches, one folder per remote. Clicking a ref shows its history.
(function (GV) {
  "use strict";
  var u = GV.util;
  /** Must match ALL_REFS in src/viewSelection.ts. */
  GV.ALL_REFS = ":all";
  /** `refs/heads/x` → `x`, `refs/remotes/origin/x` → `origin/x`, `refs/tags/v1` → `v1`; others as is. */
  GV.shortRefName = function (full) {
    return String(full).replace(/^refs\/(heads|remotes|tags)\//, "");
  };

  /**
   * Pure: nests branch entries by the "/" segments of their label ("feature/login" under
   * "feature"). entries: [{ label, … }] (labels are display names: local names as-is, remote
   * names with the remote prefix stripped). Returns nodes — folder:
   * { type: "folder", name, path, count, children }, leaf: { type: "leaf", name, path, entry } —
   * folders first, then leaves, each sorted by segment name. A folder whose only child is one
   * folder merges with it ("release/2026/01" stays one row), like the file tree's compact folders.
   * `path` is the full label prefix, so the DOM can key a folder's open state by group + path.
   */
  GV.buildBranchTree = function (entries) {
    function byName(a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; }
    function newFolder(name, path) {
      return { type: "folder", name: name, path: path, count: 0, folders: {}, leaves: [] };
    }
    function finish(folder) {
      var subs = Object.keys(folder.folders).map(function (k) { return finish(folder.folders[k]); }).sort(byName);
      var leaves = folder.leaves.sort(byName);
      var children = subs.concat(leaves);
      if (folder.name && subs.length === 1 && leaves.length === 0) {
        var only = subs[0];
        return { type: "folder", name: folder.name + "/" + only.name, path: only.path, count: only.count, children: only.children };
      }
      return { type: "folder", name: folder.name, path: folder.path, count: folder.count, children: children };
    }
    var root = newFolder("", "");
    (entries || []).forEach(function (e) {
      var label = String((e && e.label) || "");
      if (!label) return;
      var parts = label.split("/");
      if (parts.some(function (p) { return !p; })) parts = [label];
      var node = root;
      node.count++;
      for (var i = 0; i < parts.length - 1; i++) {
        if (!node.folders[parts[i]]) {
          node.folders[parts[i]] = newFolder(parts[i], node.path ? node.path + "/" + parts[i] : parts[i]);
        }
        node = node.folders[parts[i]];
        node.count++;
      }
      node.leaves.push({ type: "leaf", name: parts[parts.length - 1], path: label, entry: e });
    });
    return finish(root).children;
  };

  GV.createBranchTree = function (app, menus) {
    var UI = app.UI;
    var S = app.state;
    var rootEl = document.getElementById("branch-tree-root");

    function remoteGroupTitle(remote) {
      return (UI.branchGroupRemote || "Remote: {0}").replace("{0}", remote);
    }

    function setRevs(revs) {
      S.selectedRevs = revs;
      app.saveState();
      app.requestGraph();
    }

    /**
     * The branches on screen as plain names, to edit with Ctrl/Cmd+click:
     * - a pattern selection is spelled out into the branches it matched, so a click can take one out;
     * - HEAD's log starts from the checked-out branch, so a click *adds* to what was shown;
     * - "All branches" starts empty (adding one branch to everything means just that branch).
     */
    function editableSelection() {
      if (S.selectedRevs.indexOf(GV.ALL_REFS) >= 0) return [];
      if (S.viewRefs && S.viewRefs.length) return S.viewRefs.map(GV.shortRefName);
      if (S.selectedRevs.length === 0) return S.currentBranch ? [S.currentBranch] : [];
      return S.selectedRevs.slice();
    }

    /** Ctrl/Cmd+click: add the branch to the selection, or take it out. */
    function toggleRev(rev) {
      var list = editableSelection();
      var at = list.indexOf(rev);
      if (at >= 0) list.splice(at, 1);
      else list.push(rev);
      setRevs(list);
    }

    /**
     * Selected by name, or matched by a pattern in the selection. viewRefs holds full ref names, so
     * a local branch "x" is not lit up by a tag or remote that happens to share the name.
     */
    function isSelected(rev, refRoot) {
      if (S.selectedRevs.indexOf(rev) >= 0) return true;
      return (S.viewRefs || []).indexOf(refRoot + rev) >= 0;
    }

    function markSelected(btn, on) {
      btn.classList.toggle("gv-ref-item__btn--selected", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    }

    function refButton(classExtra, rev, labelText, current) {
      var btn = u.el("button", "gv-ref-item__btn " + (classExtra || ""));
      btn.type = "button";
      btn.setAttribute("data-rev", rev);
      btn.setAttribute("role", "treeitem");
      btn.title = rev + "\n" + (UI.branchMultiSelectHint || "Ctrl/Cmd+click to add to the view");
      btn.appendChild(u.el("span", "gv-ref-item__label", labelText));
      if (current && current === rev && current !== "HEAD") {
        btn.classList.add("gv-ref-item__btn--current");
        btn.appendChild(u.el("span", "gv-ref-badge", "✓"));
      }
      var refRoot = (classExtra || "").indexOf("--remote") >= 0 ? "refs/remotes/" : "refs/heads/";
      markSelected(btn, isSelected(rev, refRoot));
      btn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        if (ev.ctrlKey || ev.metaKey) toggleRev(rev);
        else setRevs([rev]);
      });
      // Keyboard twin of Ctrl/Cmd+click (a keyboard-activated click does not reliably carry modifiers).
      btn.addEventListener("keydown", function (ev) {
        if (ev.key !== "Enter" || !(ev.ctrlKey || ev.metaKey)) return;
        ev.preventDefault();
        ev.stopPropagation();
        toggleRev(rev);
      });
      return btn;
    }

    function headRow() {
      var row = u.el("div", "gv-ref-node");
      row.setAttribute("role", "none");
      var btn = u.el("button", "gv-ref-item__btn gv-ref-item__btn--head", UI.branchHeadRow || "HEAD");
      btn.type = "button";
      btn.setAttribute("data-rev", "");
      btn.setAttribute("role", "treeitem");
      markSelected(btn, S.selectedRevs.length === 0);
      btn.addEventListener("click", function () { setRevs([]); });
      row.appendChild(btn);
      return row;
    }

    /** Every branch, remote and tag in one graph; commits not on HEAD are dimmed. */
    function allRow() {
      var row = u.el("div", "gv-ref-node");
      row.setAttribute("role", "none");
      var btn = u.el("button", "gv-ref-item__btn gv-ref-item__btn--all", UI.branchAllRow || "All branches");
      btn.type = "button";
      btn.setAttribute("data-rev", GV.ALL_REFS);
      btn.setAttribute("role", "treeitem");
      markSelected(btn, S.selectedRevs.indexOf(GV.ALL_REFS) >= 0);
      btn.addEventListener("click", function () { setRevs([GV.ALL_REFS]); });
      row.appendChild(btn);
      return row;
    }

    /** labelText overrides the caption (tree leaves show only their last segment); rev stays full. */
    function entryItem(e, buttonClass, current, labelText) {
      var li = u.el("li", "gv-ref-item");
      var btn = refButton(buttonClass, e.rev, labelText || e.label, current);
      btn.addEventListener("contextmenu", function (ev) {
        ev.preventDefault();
        e.onContext(ev.clientX, ev.clientY);
      });
      li.appendChild(btn);
      return li;
    }

    /**
     * One "/" segment level in tree mode: a nested folder holding the branches under that prefix.
     * Depth rides on --gv-depth so the summary and item paddings indent per level (CSS calc).
     * The folder-open key is group + "/" + prefix, unique across Local and every remote.
     */
    function segmentFolder(node, groupKey, depth, buttonClass, current) {
      var det = u.el("details", "gv-ref-folder gv-ref-folder--segment");
      det.open = true;
      det.style.setProperty("--gv-depth", String(depth));
      var summary = u.el("summary", "gv-ref-folder__summary");
      summary.setAttribute("data-folder-title", groupKey + "/" + node.path);
      summary.setAttribute("aria-expanded", "true");
      summary.appendChild(u.el("span", "gv-ref-folder__chevron"));
      summary.appendChild(u.el("span", "gv-ref-folder__title", node.name));
      summary.appendChild(u.el("span", "gv-ref-folder__count", String(node.count)));
      det.appendChild(summary);
      det.addEventListener("toggle", function () {
        summary.setAttribute("aria-expanded", det.open ? "true" : "false");
      });
      var ul = u.el("ul", "gv-ref-folder__list");
      appendNodes(node.children, groupKey, depth + 1, ul, buttonClass, current);
      det.appendChild(ul);
      return det;
    }

    function appendNodes(nodes, groupKey, depth, ul, buttonClass, current) {
      nodes.forEach(function (node) {
        if (node.type === "leaf") {
          ul.appendChild(entryItem(node.entry, buttonClass, current, node.name));
        } else {
          var li = u.el("li", "gv-ref-item--segment");
          li.appendChild(segmentFolder(node, groupKey, depth, buttonClass, current));
          ul.appendChild(li);
        }
      });
    }

    /** entries: [{ rev, label, onContext(x, y) }] — flat list, or nested by label segment in tree mode. */
    function folder(title, extraClass, open, entries, buttonClass, current) {
      var det = u.el("details", "gv-ref-folder" + (extraClass ? " " + extraClass : ""));
      det.open = open;
      var summary = u.el("summary", "gv-ref-folder__summary");
      summary.setAttribute("data-folder-title", title);
      summary.setAttribute("aria-expanded", open ? "true" : "false");
      summary.appendChild(u.el("span", "gv-ref-folder__chevron"));
      summary.appendChild(u.el("span", "gv-ref-folder__title", title));
      summary.appendChild(u.el("span", "gv-ref-folder__count", String(entries.length)));
      det.appendChild(summary);
      det.addEventListener("toggle", function () {
        summary.setAttribute("aria-expanded", det.open ? "true" : "false");
      });
      var ul = u.el("ul", "gv-ref-folder__list");
      if (S.branchView === "tree") {
        appendNodes(GV.buildBranchTree(entries), title, 1, ul, buttonClass, current);
      } else {
        entries.forEach(function (e) { ul.appendChild(entryItem(e, buttonClass, current)); });
      }
      det.appendChild(ul);
      return det;
    }

    function stripRemote(fullName) {
      return fullName.indexOf("/") >= 0 ? fullName.split("/").slice(1).join("/") : fullName;
    }

    /**
     * Every graph reply rebuilds the tree. Keep what the user had: which folders were open, and
     * which ref had keyboard focus (otherwise selecting a branch from the keyboard drops focus to
     * the page and Ctrl/Cmd+Enter has nothing to act on).
     */
    function snapshot() {
      var open = {};
      Array.prototype.forEach.call(rootEl.querySelectorAll("details.gv-ref-folder"), function (d) {
        var s = d.querySelector("summary");
        if (s) open[s.getAttribute("data-folder-title") || s.textContent] = d.open;
      });
      var a = document.activeElement;
      var focus = a && rootEl.contains(a) && a.hasAttribute("data-rev")
        ? { rev: a.getAttribute("data-rev"), cls: a.className.indexOf("--remote") >= 0 ? "--remote" : "" }
        : null;
      return { open: open, focus: focus };
    }

    function restore(snap) {
      Array.prototype.forEach.call(rootEl.querySelectorAll("details.gv-ref-folder"), function (d) {
        var s = d.querySelector("summary");
        var title = s ? s.getAttribute("data-folder-title") || s.textContent : "";
        if (Object.prototype.hasOwnProperty.call(snap.open, title)) d.open = snap.open[title];
        // A selected branch inside a collapsed remote folder would be invisible.
        if (d.querySelector(".gv-ref-item__btn--selected")) d.open = true;
      });
      if (!snap.focus) return;
      var buttons = rootEl.querySelectorAll(".gv-ref-item__btn[data-rev]");
      for (var i = 0; i < buttons.length; i++) {
        var b = buttons[i];
        var sameKind = (b.className.indexOf("--remote") >= 0 ? "--remote" : "") === snap.focus.cls;
        if (b.getAttribute("data-rev") === snap.focus.rev && sameKind) {
          b.focus();
          return;
        }
      }
    }

    var lastTree = null; // last payload, so the flat/tree toggle can redraw without a host round-trip

    function render(tree) {
      if (!rootEl || !tree) return;
      lastTree = tree;
      var snap = snapshot();
      rootEl.textContent = "";
      var cur = tree.current || "";
      rootEl.appendChild(headRow());
      rootEl.appendChild(allRow());
      var locals = tree.locals || [];
      if (locals.length) {
        rootEl.appendChild(folder(UI.branchGroupLocal || "Local", "", true, locals.map(function (name) {
          return { rev: name, label: name, onContext: function (x, y) { menus.forLocalBranch(name, name === cur, x, y); } };
        }), "gv-ref-item__btn--local", cur));
      }
      (tree.remotes || []).forEach(function (g) {
        if (!g || !g.branches || !g.branches.length) return;
        rootEl.appendChild(folder(remoteGroupTitle(g.remote || ""), "gv-ref-folder--remote", false, g.branches.map(function (full) {
          return { rev: full, label: stripRemote(full), onContext: function (x, y) { menus.forRemoteBranch(full, x, y); } };
        }), "gv-ref-item__btn--remote", cur));
      });
      restore(snap);
      applyFilter();
    }

    // ---- Flat / tree toggle --------------------------------------------------------------------
    // The button shows the view you switch TO, as in the changed-files pane. The choice is
    // per-workspace state on the host (setBranchView), like the file view; group folders keep
    // their open state across the switch because render() snapshots by folder title.

    var ICON_LIST = "<svg width=\"14\" height=\"14\" viewBox=\"0 0 16 16\" aria-hidden=\"true\" fill=\"currentColor\">" +
      "<rect x=\"2\" y=\"3\" width=\"12\" height=\"1.6\" rx=\".8\"/><rect x=\"2\" y=\"7.2\" width=\"12\" height=\"1.6\" rx=\".8\"/>" +
      "<rect x=\"2\" y=\"11.4\" width=\"12\" height=\"1.6\" rx=\".8\"/></svg>";
    var ICON_TREE = "<svg width=\"14\" height=\"14\" viewBox=\"0 0 16 16\" aria-hidden=\"true\" fill=\"currentColor\">" +
      "<rect x=\"1.5\" y=\"2.5\" width=\"8\" height=\"1.6\" rx=\".8\"/><rect x=\"5\" y=\"7.2\" width=\"9.5\" height=\"1.6\" rx=\".8\"/>" +
      "<rect x=\"5\" y=\"11.9\" width=\"9.5\" height=\"1.6\" rx=\".8\"/><rect x=\"2.6\" y=\"4\" width=\"1.4\" height=\"8.6\"/></svg>";

    var viewBtn = document.getElementById("btn-branch-view");
    function applyBranchViewBtn() {
      if (!viewBtn) return;
      var treeMode = S.branchView === "tree";
      var title = treeMode
        ? UI.branchViewAsFlat || "View branches as flat list"
        : UI.branchViewAsTree || "View branches as tree";
      viewBtn.innerHTML = treeMode ? ICON_LIST : ICON_TREE;
      viewBtn.title = title;
      viewBtn.setAttribute("aria-label", title);
      viewBtn.setAttribute("aria-pressed", treeMode ? "true" : "false");
    }
    if (viewBtn) {
      viewBtn.addEventListener("click", function () {
        S.branchView = S.branchView === "tree" ? "flat" : "tree";
        app.post("setBranchView", { mode: S.branchView });
        app.saveState();
        applyBranchViewBtn();
        if (lastTree) render(lastTree);
      });
    }
    applyBranchViewBtn();

    // ---- Filter box --------------------------------------------------------------------------
    // Case-insensitive substring match on the full name, so "origin/" narrows to one remote and
    // "chore" to every chore/… branch. HEAD and All branches stay; folders without a match hide
    // and folders with one open — and go back to how the user had them once the filter is cleared.

    var filterInput = document.getElementById("branch-filter");
    var filterQuery = "";
    var openBeforeFilter = null; // folder title → open, taken when a filter starts

    function folderTitle(d) {
      var s = d.querySelector("summary");
      return s ? s.getAttribute("data-folder-title") || s.textContent : "";
    }

    function applyFilter() {
      if (!rootEl) return;
      var q = filterQuery.trim().toLowerCase();
      var folders = rootEl.querySelectorAll("details.gv-ref-folder");
      var anyMatch = false;
      Array.prototype.forEach.call(folders, function (d) {
        var hits = 0;
        Array.prototype.forEach.call(d.querySelectorAll(".gv-ref-item"), function (li) {
          var btn = li.querySelector("[data-rev]");
          var name = btn ? btn.getAttribute("data-rev").toLowerCase() : "";
          var show = !q || name.indexOf(q) >= 0;
          li.hidden = !show;
          if (show) hits++;
        });
        d.hidden = !!q && hits === 0;
        if (q && hits) d.open = true;
        if (hits) anyMatch = true;
      });
      var empty = rootEl.querySelector(".gv-ref-filter-empty");
      if (q && !anyMatch) {
        if (!empty) {
          empty = u.el("div", "gv-ref-filter-empty");
          empty.setAttribute("role", "status");
          rootEl.appendChild(empty);
        }
        empty.textContent = (UI.branchFilterNoMatch || "No branch matches “{0}”").replace("{0}", filterQuery.trim());
      } else if (empty) {
        empty.parentNode.removeChild(empty);
      }
    }

    function setFilter(value) {
      var was = filterQuery.trim();
      filterQuery = value;
      if (!was && value.trim()) {
        openBeforeFilter = {};
        Array.prototype.forEach.call(rootEl.querySelectorAll("details.gv-ref-folder"), function (d) {
          openBeforeFilter[folderTitle(d)] = d.open;
        });
      }
      applyFilter();
      if (was && !value.trim() && openBeforeFilter) {
        Array.prototype.forEach.call(rootEl.querySelectorAll("details.gv-ref-folder"), function (d) {
          var t = folderTitle(d);
          if (Object.prototype.hasOwnProperty.call(openBeforeFilter, t)) d.open = openBeforeFilter[t];
        });
        openBeforeFilter = null;
      }
    }

    if (filterInput) {
      filterInput.addEventListener("input", function () { setFilter(filterInput.value); });
      filterInput.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape" && filterInput.value) {
          ev.preventDefault();
          filterInput.value = "";
          setFilter("");
        } else if (ev.key === "ArrowDown") {
          var first = rootEl.querySelector(".gv-ref-item:not([hidden]) [data-rev]");
          if (first) {
            ev.preventDefault();
            first.focus();
          }
        }
      });
    }

    return { render: render };
  };
})(window.GV = window.GV || {});
