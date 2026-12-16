// 看板：路由组与供应商 × 模型。高密度列表/紧凑卡片双视图，支持一键折叠/展开、状态筛选与快速定位。
import { add, h, icon, mount as fill } from "../dom.js";
import { t, presetName } from "../i18n.js";
import { api } from "../api.js";
import { state, on, isActive, providerById, presetById, local } from "../store.js";
import { lineField, sweepLineFields } from "../linefield.js";
import { VERDICTS, SEVERITY, ABNORMAL, relTime, fmtPct, fmtTime, historyCost, DEFAULT_CONFIG, routingLabel, memberLabel, memberUsable, memberWhyNot } from "../format.js";
import { dateRange, rangeBounds } from "../components/daterange.js";
import { button, select, combobox, segmented, toast, dialog, field, skeleton, empty, errorState, verdictBadge, statusBadge, keyControl, helpLabel } from "../components/ui.js";
import { adoptBatch } from "./detect.js";

const ui = {
  range: { kind: "7d" },
  seenProviders: new Set(),
  verdict: "", // "" | "abnormal" | "checked" | "match" | "doubt" | "mismatch" | "other" | "never"
  scope: "all", // "all" | "groups" | "providers"
  target: "", // "" | "group:<id>" | "provider:<id>"
  q: "",
  view: local.get("board.view") === "grid" ? "grid" : "list",
  collapsed: new Set(),
  filterCollapsed: new Set(),
};

const isFiltering = () => Boolean(ui.q.trim() || ui.target || ui.verdict);
const activeCollapseSet = () => (isFiltering() ? ui.filterCollapsed : ui.collapsed);

function recentList(cell) {
  let recent = Array.isArray(cell.recent) ? cell.recent.filter(Boolean) : [];
  // 约定没写顺序：若第一项等于最新判定而最后一项不等，说明是新的在前，翻过来。
  const last = cell.last?.verdict;
  if (recent.length > 1 && last && recent[0] === last && recent[recent.length - 1] !== last) recent = [...recent].reverse();
  return recent.slice(-12);
}

function stripColumns(recent) {
  return recent.map((verdict) => ({
    level: SEVERITY[verdict] || 1,
    tall: verdict === "unlisted" || verdict === "failed" ? 0.5 : 1,
    ink: `--verdict-${VERDICTS.includes(verdict) ? verdict : "unlisted"}`,
  }));
}

function stripTitle(recent) {
  if (!recent.length) return t("board.never");
  const counts = {};
  for (const verdict of recent) counts[verdict] = (counts[verdict] || 0) + 1;
  const detail = VERDICTS.filter((v) => counts[v]).map((v) => `${t(`verdict.${v}`)} ${counts[v]}`).join(t("list.sep"));
  return t("board.recentTip", { n: recent.length, detail });
}

function matchesVerdict(last, filter) {
  if (!filter) return true;
  const v = last?.verdict || "";
  if (filter === "abnormal") return Boolean(v && ABNORMAL.has(v));
  if (filter === "checked") return Boolean(v);
  if (filter === "match") return v === "match";
  if (filter === "doubt") return v === "weak" || v === "family";
  if (filter === "mismatch") return v === "mismatch";
  if (filter === "other") return v === "unlisted" || v === "failed";
  if (filter === "never") return !v;
  return true;
}

function summarize(items) {
  const s = { total: items.length, checked: 0, match: 0, weak: 0, family: 0, doubt: 0, mismatch: 0, unlisted: 0, failed: 0, other: 0, never: 0, abnormal: 0 };
  for (const item of items) {
    const v = item?.last?.verdict;
    if (!v) {
      s.never += 1;
      continue;
    }
    s.checked += 1;
    if (v === "match") s.match += 1;
    else if (v === "weak") {
      s.weak += 1;
      s.doubt += 1;
    } else if (v === "family") {
      s.family += 1;
      s.doubt += 1;
    } else if (v === "mismatch") s.mismatch += 1;
    else if (v === "unlisted") {
      s.unlisted += 1;
      s.other += 1;
    } else if (v === "failed") {
      s.failed += 1;
      s.other += 1;
    }
    if (ABNORMAL.has(v)) s.abnormal += 1;
  }
  return s;
}

function healthBar(stats, cls = "hbar") {
  const segs = [
    ["match", stats.match],
    ["weak", stats.weak],
    ["family", stats.family],
    ["mismatch", stats.mismatch],
    ["unlisted", stats.unlisted],
    ["failed", stats.failed],
    ["none", stats.never],
  ].filter(([, n]) => n > 0);
  return h("span", { class: cls, "aria-hidden": "true" },
    segs.map(([v, n]) => h("i", { dataset: { v }, style: { flexGrow: String(n) } })));
}

function openCheckup(provider) {
  const models = provider.models || [];
  const chosen = new Set(models.map((m) => m.id));
  let presetId = presetById(state.settings.defaultPresetId)?.id || state.presets[0]?.id || "";
  const estimate = h("p", { class: "note mono" });
  const paint = () => {
    const rounds = presetById(presetId)?.config?.rounds || DEFAULT_CONFIG.rounds;
    const n = chosen.size * rounds;
    estimate.textContent = t("checkup.estimate", { n, models: chosen.size, rounds, total: n * 3 });
    startBtn.disabled = chosen.size === 0;
  };
  const list = h("div", { class: "model-list", style: "max-height:240px" }, models.map((model) => {
    const box = h("input", { type: "checkbox", class: "check", checked: true });
    box.addEventListener("change", () => {
      if (box.checked) chosen.add(model.id);
      else chosen.delete(model.id);
      paint();
    });
    return h("label", { class: "list-row", style: "cursor:pointer" }, box, h("span", { class: "mono small ellipsis", text: model.id }));
  }));
  const setAll = (value) => {
    for (const box of list.querySelectorAll("input")) box.checked = value;
    chosen.clear();
    if (value) for (const model of models) chosen.add(model.id);
    paint();
  };
  let keyId = "";
  const gateway = provider?.kind === "gateway" || (provider?.source === "magpie" && state.settings.viaGateway !== false);
  const keyBox = gateway ? { mode: "none", el: null } : keyControl({ provider, value: "", onChange: (id) => {
    keyId = id;
  } });
  const startBtn = button(t("checkup.start"), { variant: "primary", icon: "play", onClick: async () => {
    const body = { providerId: provider.id };
    if (presetId) body.presetId = presetId;
    if (chosen.size !== models.length) body.models = [...chosen];
    // 体检接口不带密钥；指定了某一把时改走 POST api/runs（来源仍记为体检）。
    const result = keyId
      ? await api.startRuns({ targets: models.filter((model) => chosen.has(model.id)).map((model) => ({ providerId: provider.id, model: model.id, keyId })), ...(presetId ? { presetId } : {}), origin: "checkup" })
      : await api.checkup(body);
    adoptBatch(result?.runs || [], result?.batchId, { openDetect: dlg.el.open });
    toast(t("checkup.started", { n: result?.runs?.length ?? chosen.size }), "ok");
    dlg.close();
  } });
  const dlg = dialog({
    title: t("checkup.title", { name: provider.name }),
    body: [
      field(t("detect.preset"), select({
        value: presetId, options: state.presets.length ? state.presets.map((p) => ({ value: p.id, label: presetName(p.name) })) : [{ value: "", label: t("checkup.defaultPreset") }],
        onChange: (id) => {
          presetId = id;
          paint();
        },
      })),
      keyBox.mode === "select" ? field(t("detect.key"), keyBox.el) : null,
      h("div", { class: "stack" },
        h("div", { class: "row" }, h("span", { class: "field-label grow", text: t("checkup.models", { n: models.length }) }),
          button(t("common.all"), { sm: true, variant: "ghost", onClick: () => setAll(true) }),
          button(t("common.none"), { sm: true, variant: "ghost", onClick: () => setAll(false) })),
        models.length ? list : h("p", { class: "note", text: t("detect.noModels") })),
      estimate,
      h("p", { class: "note", text: t("checkup.note") }),
    ],
    footer: [button(t("common.cancel"), { onClick: () => dlg.close() }), startBtn],
  });
  paint();
}

// 路由组体检：选预设、勾成员（默认勾组内启用的），每个成员各测一次。
function openGroupCheckup(group) {
  const members = group.members || [];
  const chosen = new Set(members.filter((member) => memberUsable(member) && !member.off).map((member) => member.ref));
  let presetId = presetById(state.settings.defaultPresetId)?.id || state.presets[0]?.id || "";
  const estimate = h("p", { class: "note mono" });
  const paint = () => {
    const rounds = presetById(presetId)?.config?.rounds || DEFAULT_CONFIG.rounds;
    estimate.textContent = chosen.size ? t("group.estimate", { n: chosen.size, rounds, total: chosen.size * rounds * 3 }) : t("group.needMember");
    startBtn.disabled = chosen.size === 0;
  };
  const list = h("div", { class: "member-list", role: "group", "aria-label": t("group.members") }, members.map((member) => {
    const usable = memberUsable(member);
    const box = h("input", { type: "checkbox", class: "check", checked: chosen.has(member.ref), disabled: !usable });
    box.addEventListener("change", () => {
      if (box.checked) chosen.add(member.ref);
      else chosen.delete(member.ref);
      paint();
    });
    return h("label", { class: `member-row${member.off ? " off" : ""}${usable ? "" : " disabled"}` }, box,
      h("span", { class: "name ellipsis", text: member.providerName || member.providerId || "?" }),
      h("span", { class: "mono ellipsis grow", text: member.model }),
      h("span", { class: "mono faint nowrap", text: member.keyHint || t("group.keyAuto") }),
      member.matched ? h("span", { class: "chip", text: t("group.matched") }) : null,
      member.off ? h("span", { class: "chip off", text: t("group.memberOff") }) : null,
      usable ? null : h("span", { class: "chip off", text: memberWhyNot(member) }));
  }));
  const startBtn = button(t("checkup.start"), { variant: "primary", icon: "play", onClick: async () => {
    const result = await api.checkup({ groupId: group.id, ...(presetId ? { presetId } : {}), members: [...chosen] });
    adoptBatch(result?.runs || [], result?.batchId, { openDetect: dlg.el.open });
    const skipped = Array.isArray(result?.skipped) ? result.skipped.length : 0;
    toast(t("checkup.started", { n: result?.runs?.length ?? chosen.size }) + (skipped ? ` · ${t("group.skipped", { n: skipped }).replace(/[:：]$/, "")}` : ""), "ok");
    dlg.close();
  } });
  const dlg = dialog({
    title: t("group.checkup.title", { name: group.name || group.id }),
    body: [
      field(t("detect.preset"), select({
        value: presetId, options: state.presets.length ? state.presets.map((p) => ({ value: p.id, label: presetName(p.name) })) : [{ value: "", label: t("checkup.defaultPreset") }],
        onChange: (id) => {
          presetId = id;
          paint();
        },
      })),
      h("div", { class: "stack" }, h("span", { class: "field-label", text: t("group.membersN", { n: members.length }) }), list),
      estimate,
      h("p", { class: "note", text: t("group.explain") }),
    ],
    footer: [button(t("common.cancel"), { onClick: () => dlg.close() }), startBtn],
  });
  paint();
}

export function mount(root) {
  let data = null;
  let error = null;
  let loading = true;
  let reloadTimer = 0;
  let request = null;
  let visibleKeys = [];
  let targetCombo = null;
  let scopeSeg = null;
  let lastScopeKey = "";
  let sectionSyncs = [];
  let activeRunKey = "";
  const offs = [];

  const body = h("div", { class: "stack gap-8" });
  const summary = h("div", {});
  const toolbar = h("div", { class: "board-toolbar filters" });
  /** 切换区间时清掉旧统计，避免旧数据暂时显示在新日期下。 */
  function changeRange(next) {
    ui.range = next;
    data = null;
    load(false);
  }
  add(root, h("div", { class: "range-row" }, dateRange({ value: ui.range, onChange: changeRange }),
    h("span", { class: "small faint", text: t("board.rangeHint") })), summary, toolbar, body);

  const scopeSlot = h("span", { class: "board-scope-slot" });
  const targetSlot = h("span", { class: "board-target-slot" });

  const search = h("input", { class: "input search", type: "search", placeholder: t("board.search"), "aria-label": t("board.search"), value: ui.q });
  search.addEventListener("input", () => {
    ui.q = search.value;
    ui.filterCollapsed.clear();
    render();
  });

  const abnormalBtn = button(t("board.onlyAbnormal"), { sm: true, help: t("board.tip.onlyAbnormal"), onClick: () => {
    ui.verdict = ui.verdict === "abnormal" ? "" : "abnormal";
    ui.filterCollapsed.clear();
    syncToolbar();
    render();
  } });

  const foldBtn = h("button", { type: "button", class: "btn btn-sm", onClick: () => {
    if (!visibleKeys.length) return;
    const set = activeCollapseSet();
    const anyOpen = visibleKeys.some((k) => !set.has(k));
    if (anyOpen) for (const k of visibleKeys) set.add(k);
    else for (const k of visibleKeys) set.delete(k);
    render();
  } });

  const viewSeg = segmented({
    label: t("board.view.label"),
    value: ui.view,
    options: [
      { value: "list", label: t("board.view.list"), icon: "list" },
      { value: "grid", label: t("board.view.grid"), icon: "board" },
    ],
    onChange: (next) => {
      ui.view = next;
      local.set("board.view", next);
      render();
    },
  });

  const updated = h("span", { class: "small faint mono board-updated" });
  const refreshBtn = button("", { icon: "refresh", sm: true, variant: "ghost", title: t("common.refresh"), onClick: () => load(false) });

  const rightCluster = h("div", { class: "board-toolbar-right" }, foldBtn, viewSeg, updated, refreshBtn);
  add(toolbar, scopeSlot, targetSlot, search, abnormalBtn, rightCluster);

  function currentGroups() {
    return Array.isArray(data?.groups) ? data.groups
      : state.groups.map((group) => ({ ...group, members: (group.members || []).map((member) => ({ ...member, last: null, counts: {}, recent: [] })) }));
  }

  function allCells() {
    const cells = [...(data?.cells || [])];
    const seen = new Set(cells.map((cell) => `${cell.providerId}\u0000${cell.model}`));
    // 服务端没给出的模型也补一个“未检测”的空格，矩阵才完整。
    for (const provider of state.providers) {
      for (const model of provider.models || []) {
        const key = `${provider.id}\u0000${model.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        cells.push({ providerId: provider.id, providerName: provider.name, model: model.id, last: null, counts: {}, recent: [] });
      }
    }
    return cells;
  }

  function targetOptions() {
    const groups = currentGroups();
    const hasGroups = groups.length > 0;
    const opts = [{ value: "", label: hasGroups ? t("board.allTargets") : t("filter.allProviders") }];
    const cellsByProvider = new Map();
    for (const cell of allCells()) {
      if (!cellsByProvider.has(cell.providerId)) cellsByProvider.set(cell.providerId, []);
      cellsByProvider.get(cell.providerId).push(cell);
    }
    for (const provider of state.providers) {
      const list = cellsByProvider.get(provider.id) || [];
      const stats = summarize(list);
      const chips = [{ text: t(provider.kind === "gateway" ? "kind.gateway" : "kind.key"), cls: provider.kind === "gateway" ? "" : "accent" }];
      if (stats.abnormal) chips.push({ text: String(stats.abnormal), cls: "bad" });
      opts.push({
        value: `provider:${provider.id}`,
        label: presetName(provider.name),
        sub: t("board.checkedRatio", { checked: stats.checked, total: stats.total }),
        chips,
      });
    }
    for (const group of groups) {
      const stats = summarize(group.members || []);
      const chips = [{ text: t("group.term") }];
      if (stats.abnormal) chips.push({ text: String(stats.abnormal), cls: "bad" });
      opts.push({
        value: `group:${group.id}`,
        label: group.name || group.id,
        sub: t("board.checkedRatio", { checked: stats.checked, total: stats.total }),
        chips,
      });
    }
    return opts;
  }

  function mountTargetPicker() {
    targetCombo = combobox({
      value: ui.target,
      options: targetOptions,
      aria: t("board.pickTarget"),
      placeholder: t("board.pickTarget"),
      onChange: (next) => {
        ui.target = next;
        ui.filterCollapsed.clear();
        if (next.startsWith("group:") && ui.scope === "providers") ui.scope = "all";
        if (next.startsWith("provider:") && ui.scope === "groups") ui.scope = "all";
        render();
      },
    });
    fill(targetSlot, targetCombo);
  }

  function syncToolbar() {
    const onAbnormal = ui.verdict === "abnormal";
    abnormalBtn.setAttribute("aria-pressed", onAbnormal ? "true" : "false");
    abnormalBtn.classList.toggle("btn-primary", onAbnormal);
    if (targetCombo && targetCombo.get() !== ui.target) targetCombo.set(ui.target);
    const set = activeCollapseSet();
    const anyOpen = visibleKeys.some((k) => !set.has(k));
    foldBtn.disabled = visibleKeys.length === 0;
    const foldLabel = anyOpen ? t("board.collapseAll") : t("board.expandAll");
    foldBtn.title = foldLabel;
    foldBtn.setAttribute("aria-label", foldLabel);
    fill(foldBtn, icon(anyOpen ? "fold" : "unfold", 14), h("span", { text: foldLabel }));
    for (const sync of sectionSyncs) sync();
  }

  function paintScope(groupCount, providerCount) {
    if (!groupCount) {
      scopeSlot.hidden = true;
      fill(scopeSlot, null);
      scopeSeg = null;
      lastScopeKey = "";
      if (ui.scope !== "all") ui.scope = "all";
      return;
    }
    scopeSlot.hidden = false;
    const key = `${groupCount}:${providerCount}`;
    if (scopeSeg && key === lastScopeKey) {
      scopeSeg.set(ui.scope);
      return;
    }
    lastScopeKey = key;
    scopeSeg = segmented({
      label: t("detect.targetType"),
      value: ui.scope,
      options: [
        { value: "all", label: t("board.scope.all") },
        { value: "providers", label: `${t("board.scope.providers")} ${providerCount}` },
        { value: "groups", label: `${t("board.scope.groups")} ${groupCount}` },
      ],
      onChange: (next) => {
        ui.scope = next;
        if (next === "groups" && ui.target.startsWith("provider:")) ui.target = "";
        if (next === "providers" && ui.target.startsWith("group:")) ui.target = "";
        syncToolbar();
        render();
      },
    });
    fill(scopeSlot, scopeSeg);
  }

  async function load(quiet) {
    // 快速切换时间段或后台刷新时，仅允许最后一次请求更新看板。
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    if (!quiet) {
      loading = !data;
      error = null;
      render();
    }
    try {
      const result = await api.board(rangeBounds(ui.range), signal);
      if (signal.aborted) return;
      data = result;
      error = null;
    } catch (err) {
      if (signal.aborted) return;
      if (!quiet || !data) error = err;
    }
    loading = false;
    targetCombo?.set(ui.target);
    render();
  }

  function statBtn(label, n, v, filterKey, tip, sub) {
    const active = ui.verdict === filterKey;
    const btn = h("button", {
      type: "button",
      class: "bsum-item",
      dataset: { ...(v ? { v } : {}), ...(tip ? { help: tip } : {}) },
      "aria-pressed": active ? "true" : "false",
      onClick: () => {
        ui.verdict = ui.verdict === filterKey ? "" : filterKey;
        ui.filterCollapsed.clear();
        render();
      },
    },
    h("span", { class: "bsum-n" }, h("b", { text: String(n) }), sub ? h("small", { class: "mono faint", text: sub }) : null),
    h("span", { class: "bsum-label" }, v && v !== "none" ? icon(`v-${v}`, 12) : null, h("span", { class: tip ? "has-help" : null, text: label })));
    return btn;
  }

  function renderSummary(items) {
    const s = summarize(items);
    fill(summary, h("div", { class: "board-summary" },
      h("div", { class: "bsum-row" },
        statBtn(t("board.sum.checked"), s.checked, "", "checked", t("board.tip.sumChecked"), s.total ? `/${s.total}` : ""),
        statBtn(t("board.sum.match"), s.match, "match", "match", t("board.tip.sumMatch")),
        statBtn(t("board.sum.doubt"), s.doubt, "weak", "doubt", t("board.tip.sumDoubt")),
        statBtn(t("board.sum.mismatch"), s.mismatch, "mismatch", "mismatch", t("board.tip.sumMismatch")),
        s.other || ui.verdict === "other" ? statBtn(t("board.sum.other"), s.other, "unlisted", "other", t("board.tip.sumOther")) : null,
        statBtn(t("board.sum.never"), s.never, "none", "never", t("board.tip.sumNever"))),
      s.total ? healthBar(s, "bsum-bar") : null));
  }

  function groupStatsEl(stats) {
    const items = [];
    if (stats.match) items.push(h("span", { class: "gstat", dataset: { v: "match" }, title: `${t("board.sum.match")} ${stats.match}` }, icon("v-match", 11), h("span", { text: String(stats.match) })));
    if (stats.doubt) items.push(h("span", { class: "gstat", dataset: { v: "weak" }, title: `${t("board.sum.doubt")} ${stats.doubt}` }, icon("v-weak", 11), h("span", { text: String(stats.doubt) })));
    if (stats.mismatch) items.push(h("span", { class: "gstat", dataset: { v: "mismatch" }, title: `${t("board.sum.mismatch")} ${stats.mismatch}` }, icon("v-mismatch", 11), h("span", { text: String(stats.mismatch) })));
    if (stats.other) items.push(h("span", { class: "gstat", dataset: { v: "unlisted" }, title: `${t("board.sum.other")} ${stats.other}` }, icon("v-unlisted", 11), h("span", { text: String(stats.other) })));
    if (stats.never && stats.checked) items.push(h("span", { class: "gstat", dataset: { v: "none" }, title: `${t("board.sum.never")} ${stats.never}` }, h("span", { text: `— ${stats.never}` })));
    return h("span", { class: "group-stats" },
      items.length ? h("span", { class: "gstats-pills mono" }, items) : h("span", { class: "small faint", text: t("board.never") }),
      stats.total ? healthBar(stats, "hbar") : null,
      h("span", { class: "gstats-ratio mono faint", title: t("board.checkedRatio", { checked: stats.checked, total: stats.total }), text: `${stats.checked}/${stats.total}` }));
  }

  function sectionHead(title, keys, abnormalCount) {
    const foldSecBtn = h("button", { type: "button", class: "btn btn-ghost btn-sm board-sec-fold", onClick: () => {
      const cur = activeCollapseSet();
      const anyOpen = keys.some((k) => !cur.has(k));
      if (anyOpen) for (const k of keys) cur.add(k);
      else for (const k of keys) cur.delete(k);
      render();
    } });
    const syncBtn = () => {
      const anyOpen = keys.some((k) => !activeCollapseSet().has(k));
      const label = anyOpen ? t("board.collapseSection") : t("board.expandSection");
      foldSecBtn.title = label;
      foldSecBtn.setAttribute("aria-label", label);
      fill(foldSecBtn, icon(anyOpen ? "fold" : "unfold", 13), h("span", { text: label }));
    };
    syncBtn();
    sectionSyncs.push(syncBtn);
    return h("div", { class: "board-sec-head" },
      h("h2", { class: "board-heading", text: title }),
      h("span", { class: "mono small faint", text: String(keys.length) }),
      abnormalCount ? h("span", { class: "verdict small", dataset: { v: "mismatch" } }, icon("warn", 11), h("span", { text: t("board.groupBad", { n: abnormalCount }) })) : null,
      h("span", { class: "grow" }),
      foldSecBtn);
  }

  function render() {
    sectionSyncs = [];
    if (loading) {
      fill(summary, null);
      visibleKeys = [];
      syncToolbar();
      fill(body, skeleton(8, [22, 14, 30, 12]));
      sweepLineFields();
      return;
    }
    if (error && !data) {
      fill(summary, null);
      visibleKeys = [];
      syncToolbar();
      fill(body, errorState(t("board.loadFailed"), error, () => load(false)));
      sweepLineFields();
      return;
    }

    const cells = allCells();
    const groupList = currentGroups();
    updated.textContent = data?.updatedAt ? t("board.updatedAt", { when: fmtTime(data.updatedAt) }) : "";

    // 如果上次选中的目标已不存在，静默清空。
    if (ui.target) {
      const validTarget = (ui.target.startsWith("group:") && groupList.some((g) => `group:${g.id}` === ui.target))
        || (ui.target.startsWith("provider:") && (state.providers.some((p) => `provider:${p.id}` === ui.target) || cells.some((c) => `provider:${c.providerId}` === ui.target)));
      if (!validTarget) ui.target = "";
    }

    const providerCount = new Set(cells.map((c) => c.providerId)).size;
    paintScope(groupList.length, providerCount);

    const summaryItems = ui.scope === "groups"
      ? groupList.flatMap((g) => g.members || [])
      : (cells.length ? cells : groupList.flatMap((g) => g.members || []));
    renderSummary(summaryItems);

    if (!cells.length && !groupList.length) {
      visibleKeys = [];
      syncToolbar();
      fill(body, empty(t("board.empty"), h("a", { class: "btn", href: "#/settings/providers", text: t("detect.addProvider") }), "board"));
      sweepLineFields();
      return;
    }

    const q = ui.q.trim().toLowerCase();
    const targetGroupId = ui.target.startsWith("group:") ? ui.target.slice(6) : "";
    const targetProviderId = ui.target.startsWith("provider:") ? ui.target.slice(9) : "";

    const showGroups = ui.scope !== "providers" && !targetGroupId ? true : Boolean(targetGroupId);
    const showProviders = ui.scope !== "groups" && !targetGroupId;

    const visibleCells = showProviders ? cells.filter((cell) => {
      if (targetProviderId && cell.providerId !== targetProviderId) return false;
      if (!matchesVerdict(cell.last, ui.verdict)) return false;
      if (q && !`${cell.model} ${cell.providerName} ${cell.last?.topName || ""} ${cell.last?.top || ""}`.toLowerCase().includes(q)) return false;
      return true;
    }) : [];

    const memberOk = (group, member) => {
      if (targetGroupId && group.id !== targetGroupId) return false;
      if (targetProviderId && member.providerId !== targetProviderId) return false;
      if (!matchesVerdict(member.last, ui.verdict)) return false;
      if (q && !`${member.model} ${member.providerName || member.providerId} ${member.keyHint || ""} ${group.name || group.id} ${member.last?.topName || ""} ${member.last?.top || ""}`.toLowerCase().includes(q)) return false;
      return true;
    };
    const routeBlocks = showGroups
      ? groupList.map((group) => [group, (group.members || []).filter((member) => memberOk(group, member))]).filter(([, members]) => members.length)
      : [];

    if (!visibleCells.length && !routeBlocks.length) {
      visibleKeys = [];
      syncToolbar();
      fill(body, empty(ui.verdict === "abnormal" && !q && !ui.target ? t("board.noAbnormal") : t("board.noMatch"),
        button(t("filter.clear"), { onClick: () => {
          ui.verdict = "";
          ui.scope = "all";
          ui.target = "";
          ui.q = "";
          ui.filterCollapsed.clear();
          search.value = "";
          render();
        } }), "board"));
      sweepLineFields();
      return;
    }

    // 分组顺序跟 state.providers 走（服务端排好的顺序）；列表里已经没有的供应商排在后面。
    const providerMap = new Map();
    for (const provider of state.providers) providerMap.set(provider.id, []);
    for (const cell of visibleCells) {
      if (!providerMap.has(cell.providerId)) providerMap.set(cell.providerId, []);
      providerMap.get(cell.providerId).push(cell);
    }
    const providerEntries = [...providerMap.entries()].filter(([, list]) => list.length);

    const routeKeys = routeBlocks.map(([group]) => `group:${group.id}`);
    const providerKeys = providerEntries.map(([providerId]) => `provider:${providerId}`);
    // 仅首次出现时折叠，刷新和切换日期保留用户展开的供应商。
    for (const key of providerKeys) {
      if (ui.seenProviders.has(key)) continue;
      ui.seenProviders.add(key);
      ui.collapsed.add(key);
    }
    visibleKeys = [...providerKeys, ...routeKeys];
    syncToolbar();

    const routeBad = routeBlocks.reduce((acc, [, members]) => acc + members.filter((m) => m.last && ABNORMAL.has(m.last.verdict)).length, 0);
    const providerBad = providerEntries.reduce((acc, [, list]) => acc + list.filter((c) => c.last && ABNORMAL.has(c.last.verdict)).length, 0);

    fill(body,
      providerEntries.length ? sectionHead(t("board.providers"), providerKeys, providerBad) : null,
      providerEntries.map(([providerId, list]) => providerGroupEl(providerId, list)),
      routeBlocks.length ? sectionHead(t("group.term"), routeKeys, routeBad) : null,
      routeBlocks.map(([group, members]) => routeGroupEl(group, members)));
    sweepLineFields();
  }

  // 一个路由组：和供应商分组同一套折叠；支持紧凑列表与紧凑卡片。
  function memberCell(group, member) {
    const usable = memberUsable(member);
    const provider = providerById(member.providerId);
    const viaGateway = Boolean(member.keyId) && (provider?.kind === "gateway" || (provider?.source === "magpie" && state.settings.viaGateway !== false));
    const query = `group=${encodeURIComponent(group.id)}&member=${encodeURIComponent(member.ref)}`;
    return {
      ...member,
      providerName: member.providerName || member.providerId,
      groupId: group.id, memberRef: member.ref,
      title: memberLabel(member, { model: false }), sub: member.model,
      tag: member.off ? t("group.memberOff") : usable ? "" : memberWhyNot(member),
      note: viaGateway && !member.last ? t("group.gatewayKey") : "",
      dim: Boolean(member.off) || !usable,
      detectHref: usable ? `#/detect?${query}` : null,
      trendHref: `#/history?${query}&trend=1`,
    };
  }

  function renderItemsContainer(items, { isMember = false } = {}) {
    if (ui.view === "grid") {
      return h("div", { class: "group-grid" }, items.map(cardEl));
    }
    return h("div", { class: "board-rows" },
      h("div", { class: "board-cols", "aria-hidden": "true" },
        h("span", { text: t(isMember ? "board.col.member" : "board.col.target") }),
        helpLabel(t("board.col.verdict"), t("board.tip.colVerdict")),
        helpLabel(t("board.col.detected"), t("board.tip.colDetected")),
        h("span", { class: "right-txt" }, helpLabel(t("board.col.conf"), t("board.tip.colConf"))),
        helpLabel(t("board.col.recent"), t("board.tip.colRecent")),
        h("span", { class: "right-txt" }, helpLabel(t("board.col.runs"), t("board.tip.colRuns"))),
        h("span", {})),
      items.map((cell) => rowEl(cell)));
  }

  function buildGroupSection({ key, label, chips, metrics, stats, open, buildContent, checkupBtn }) {
    const content = h("div", { class: "board-group-body", hidden: !open }, open ? buildContent() : null);
    const toggleBtn = h("button", { type: "button", class: "group-toggle", "aria-expanded": open ? "true" : "false" },
      icon("right", 14),
      h("span", { class: "group-name ellipsis", text: label, title: label }),
      chips,
      metrics,
      groupStatsEl(stats));
    toggleBtn.addEventListener("click", () => {
      const now = toggleBtn.getAttribute("aria-expanded") !== "true";
      toggleBtn.setAttribute("aria-expanded", now ? "true" : "false");
      const set = activeCollapseSet();
      if (now) {
        set.delete(key);
        if (!content.childElementCount) fill(content, buildContent());
      } else {
        set.add(key);
      }
      content.hidden = !now;
      syncToolbar();
    });
    const health = stats.mismatch ? "mismatch" : stats.abnormal ? "abnormal" : "ok";
    return h("section", { class: "group board-group", dataset: { health }, "aria-label": label },
      h("div", { class: "group-head" }, toggleBtn, checkupBtn),
      content);
  }

  function routeGroupEl(group, members) {
    const key = `group:${group.id}`;
    const open = !activeCollapseSet().has(key);
    const all = group.members || [];
    const stats = summarize(members);
    const chips = [
      group.routing ? h("span", { class: "chip", text: routingLabel(group.routing) }) : null,
      group.off ? h("span", { class: "chip off", text: t("common.off") }) : null,
    ];
    return buildGroupSection({
      key,
      label: group.name || group.id,
      chips,
      stats,
      open,
      buildContent: () => renderItemsContainer(members.map((member) => memberCell(group, member)), { isMember: true }),
      checkupBtn: button(t("board.checkup"), { sm: true, variant: "ghost", icon: "detect", disabled: !all.some(memberUsable), onClick: () => openGroupCheckup(group) }),
    });
  }

  /** 标题统计覆盖整个供应商，不随搜索或判定筛选改变。 */
  function providerMetrics(providerId) {
    const { bad = 0, total = 0, cost } = data?.providerStats?.[providerId] ?? {};
    const rate = total ? fmtPct(bad / total) : "—";
    const costInfo = historyCost(cost);
    return h("span", { class: "provider-metrics" },
      h("span", { dataset: { help: t("board.badRateHint", { bad, total }) } },
        h("span", { class: "has-help", text: t("board.badRate") }),
        h("b", { class: "mono", text: rate, dataset: bad ? { v: "mismatch" } : {} })),
      h("span", { dataset: { help: costInfo.title ? `${t("board.tip.spend")}\n${costInfo.title}` : t("board.tip.spend") } },
        h("span", { class: "has-help", text: t("board.spend") }),
        h("b", { class: "mono", text: costInfo.text })));
  }

  function providerGroupEl(providerId, cells) {
    const key = `provider:${providerId}`;
    const provider = providerById(providerId);
    const name = provider?.name || cells[0]?.providerName || providerId;
    const open = !activeCollapseSet().has(key);
    const stats = summarize(cells);
    const chips = [
      provider ? h("span", { class: `chip ${provider.kind === "gateway" ? "" : "accent"}`, text: t(provider.kind === "gateway" ? "kind.gateway" : "kind.key") }) : null,
      provider?.unlisted ? h("span", { class: "chip", text: t("prov.unlisted") }) : null,
      provider?.off && provider.source === "manual" ? h("span", { class: "chip off", text: t("common.off") }) : null,
    ];
    return buildGroupSection({
      key,
      label: name,
      metrics: providerMetrics(providerId),
      chips,
      stats,
      open,
      buildContent: () => renderItemsContainer(cells, { isMember: false }),
      checkupBtn: provider ? button(t("board.checkup"), { sm: true, variant: "ghost", icon: "detect", disabled: !(provider.models || []).length, onClick: () => openCheckup(provider) }) : null,
    });
  }

  function viewModel(cell) {
    const last = cell.last;
    const v = last?.verdict || "none";
    const isMember = Boolean(cell.memberRef);
    const active = [...state.runs.values()].some((run) => isActive(run) && (isMember
      ? run.group?.id === cell.groupId && run.group?.ref === cell.memberRef
      : !run.group && run.target?.providerId === cell.providerId && run.target?.model === cell.model));
    const detectHref = cell.detectHref === undefined ? `#/detect?provider=${encodeURIComponent(cell.providerId)}&model=${encodeURIComponent(cell.model)}` : cell.detectHref;
    const trendHref = cell.trendHref || `#/history?provider=${encodeURIComponent(cell.providerId)}&model=${encodeURIComponent(cell.model)}&trend=1`;
    const lastRunHref = last?.id ? `#/history/${encodeURIComponent(last.id)}` : null;
    const title = cell.title || cell.model;
    const recent = recentList(cell);
    const total = Object.values(cell.counts || {}).reduce((a, b) => a + (Number(b) || 0), 0);
    const badCount = (cell.counts?.mismatch || 0) + (cell.counts?.family || 0);
    const diff = Boolean(last && (v === "mismatch" || v === "family" || v === "unlisted"));
    const topText = last ? (last.topName || last.top || t("result.noTop")) : "";
    const probText = last && last.probability !== null && last.probability !== undefined ? fmtPct(last.probability) : "—";
    return { last, v, isMember, active, detectHref, trendHref, lastRunHref, title, recent, total, badCount, diff, topText, probText };
  }

  function iconAction(href, iconName, label) {
    if (!href) return null;
    return h("a", { class: "btn btn-ghost btn-icon board-act", href, title: label, "aria-label": label }, icon(iconName, 13));
  }

  function boardVerdictEl(v) {
    const full = t(`verdict.${v}`);
    const label = v === "family" ? t("board.verdict.family") : full;
    const badge = verdictBadge(v, label);
    badge.title = full;
    return badge;
  }

  function rowEl(cell) {
    const m = viewModel(cell);
    const strip = lineField({
      mode: "strip", slots: 12, columns: stripColumns(m.recent),
      ink: `--verdict-${m.v === "none" ? "unlisted" : m.v}`, pad: 2, seg: 4,
    });
    strip.title = stripTitle(m.recent);

    const targetCol = h("div", { class: "brow-target" },
      h("span", { class: `${m.isMember ? "brow-name" : "cell-model"} ellipsis`, text: m.title, title: m.title }),
      cell.sub ? h("span", { class: "brow-sub cell-model ellipsis", text: cell.sub, title: cell.sub }) : null,
      cell.tag ? h("span", { class: "chip off", text: cell.tag }) : null);

    const verdictCol = h("div", { class: "brow-verdict" },
      m.active ? statusBadge("running", t("run.status.running"))
        : m.last ? boardVerdictEl(m.v)
        : h("span", { class: "small faint", text: t("board.never") }));

    const detectedCol = h("div", { class: "brow-detected" },
      m.last
        ? h("span", { class: `brow-top ellipsis${m.diff ? " is-diff" : ""}`, text: m.diff ? `→ ${m.topText}` : m.topText, title: m.last.top || m.topText })
        : cell.note
          ? h("span", { class: "small faint ellipsis", text: cell.note, title: cell.note })
          : h("span", { class: "faint", text: "—" }));

    const confCol = h("span", { class: `brow-conf mono${m.last ? "" : " faint"}`, text: m.probText });

    const stripCol = h("div", { class: "brow-strip" }, strip);

    const runsCol = h("div", { class: "brow-meta small faint" },
      m.last ? h("span", { class: "nowrap", text: relTime(m.last.createdAt), title: fmtTime(m.last.createdAt, { seconds: true }) }) : null,
      m.last && m.total ? h("span", { class: "mono nowrap" },
        `· ${t("board.cellCounts", { n: m.total })}`,
        m.badCount ? [h("span", { text: " · " }), h("span", { class: "brow-bad has-help", dataset: { help: t("board.tip.cellBad") }, text: t("board.cellBadShort", { k: m.badCount }) })] : null) : null);

    const actsCol = h("div", { class: "brow-actions" },
      iconAction(m.detectHref, "detect", t("board.detect")),
      m.last ? iconAction(m.trendHref, "trend", t("board.trend")) : null,
      m.lastRunHref ? iconAction(m.lastRunHref, "doc", t("board.lastRun")) : null);

    return h("div", {
      class: `board-row${cell.dim ? " dim" : ""}`,
      dataset: { v: m.v, ...(m.last ? {} : { empty: "" }) },
      "aria-label": m.title,
    }, targetCol, verdictCol, detectedCol, confCol, stripCol, runsCol, actsCol);
  }

  function cardEl(cell) {
    const m = viewModel(cell);
    const el = h("article", {
      class: `cell${cell.dim ? " dim" : ""}`,
      dataset: { v: m.v, ...(m.last ? {} : { empty: "" }) },
      "aria-label": m.title,
    });
    add(el, h("div", { class: "cell-top" },
      h("span", { class: `${m.isMember ? "" : "cell-model "}ellipsis grow`, text: m.title, title: m.title }),
      m.active ? statusBadge("running", t("run.status.running"))
        : m.last ? boardVerdictEl(m.v)
        : cell.note ? null : h("span", { class: "small faint", text: t("board.never") })));
    if (cell.sub || cell.tag) {
      add(el, h("div", { class: "cell-meta faint" },
        h("span", { class: "cell-model ellipsis grow", text: cell.sub || "", title: cell.sub || "" }),
        cell.tag ? h("span", { class: "chip off", text: cell.tag }) : null));
    }
    if (cell.note) add(el, h("p", { class: "small faint ellipsis", text: cell.note, title: cell.note }));

    const strip = lineField({
      mode: "strip", slots: 12, columns: stripColumns(m.recent),
      ink: `--verdict-${m.v === "none" ? "unlisted" : m.v}`, pad: 2, seg: 4,
    });
    strip.title = stripTitle(m.recent);

    if (m.last) {
      add(el,
        h("div", { class: "cell-meta" },
          h("span", { class: `brow-top ellipsis grow${m.diff ? " is-diff" : ""}`, text: m.diff ? `→ ${m.topText}` : m.topText, title: m.last.top || m.topText }),
          h("span", { class: "mono small", text: m.probText })),
        strip,
        h("div", { class: "cell-foot" },
          h("span", { class: "small faint ellipsis grow", title: fmtTime(m.last.createdAt, { seconds: true }) },
            relTime(m.last.createdAt),
            m.total ? ` · ${t("board.cellCounts", { n: m.total })}` : "",
            m.badCount ? [" · ", h("span", { class: "brow-bad mono", text: t("board.cellBadShort", { k: m.badCount }) })] : null),
          h("span", { class: "cell-icon-acts" },
            iconAction(m.detectHref, "detect", t("board.detect")),
            iconAction(m.trendHref, "trend", t("board.trend")),
            iconAction(m.lastRunHref, "doc", t("board.lastRun")))));
    } else {
      add(el, strip,
        h("div", { class: "cell-foot" },
          h("span", { class: "small faint grow", text: t("board.never") }),
          h("span", { class: "cell-icon-acts" }, iconAction(m.detectHref, "detect", t("board.detect")))));
    }
    return el;
  }

  const currentActiveRunKey = () => [...state.runs.values()].filter(isActive).map((r) => r.id).sort().join(",");
  activeRunKey = currentActiveRunKey();
  const queueReload = () => {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => load(true), 1200);
  };
  offs.push(on("row", queueReload));
  offs.push(on("run", () => {
    const next = currentActiveRunKey();
    if (next === activeRunKey) return;
    activeRunKey = next;
    render();
  }));
  offs.push(on("providers", () => {
    mountTargetPicker();
    queueReload();
  }));

  mountTargetPicker();
  render();
  load(false);

  return () => {
    request?.abort();
    clearTimeout(reloadTimer);
    for (const off of offs) off();
    sweepLineFields();
  };
}
