// 记录：筛选、服务端全量统计（KPI / 时间序列与维度拆分 / 目标稳定性排行 / 紧凑时间规律）、列表分页、批量操作、详情、叠图对比。
import { add, h, icon, mount as fill } from "../dom.js";
import { t, getLang, presetName } from "../i18n.js";
import { api } from "../api.js";
import { requestPrompts } from "../actions.js";
import { state, on, setRun, isActive, providerById, local } from "../store.js";
import { lineField, sweepLineFields, ticks, binCounts } from "../linefield.js";
import {
  VERDICTS, SEVERITY, ABNORMAL, fmtTime, fmtDuration, fmtPct, fmtDate, relTime, poolNumbers, apiShort, clientLabel, apiLabel, historyCost,
  configSummary, sampleStatus, isFailedSample, isLiveStatus, toMs, runKeyLabel, groupById, memberLabel, providerRef, providerRefText, protocolIssueOf,
} from "../format.js";
import {
  button, select, multiSelect, segmented, tabs, toast, confirmDialog, skeleton, empty, errorState, verdictBadge, statusBadge, helpLabel,
} from "../components/ui.js";
import { dateRange, rangeBounds, rangeIsAll } from "../components/daterange.js";
import { sampleCard } from "../components/sample.js";
import { resultPanel, rankingList, exportRuns, protocolNotice } from "../components/result.js";

const PAGE = 100;
const RANK_COLLAPSED = 8;
const ABNORMAL_LIST = [...ABNORMAL];
const VERDICT_ORDER = ["match", "weak", "family", "mismatch", "unlisted", "failed"];

const ui = {
  providerIds: [],
  models: [],
  groupIds: [],
  memberRefs: [],
  verdicts: [],
  origins: [],
  range: { kind: "all" },
  metric: "verdict", // "verdict" | "badRate" | "cost" | "duration" | "timeline"
  dim: "target", // "target" | "provider" | "model" | "group" | "origin"
  rankDim: "target", // "target" | "provider"
  rankOnlyBad: false,
  rankSort: "badRate", // "badRate" | "total" | "conf" | "dur" | "cost"
  rankSortDir: "desc", // "desc" | "asc"
  rankExpanded: false,
  heatMetric: "bad", // "bad" | "total" | "cost"
  chartsCollapsed: local.get("history.chartsCollapsed") === "1",
  selected: new Set(),
};

const navigate = (hash) => {
  location.hash = hash;
};

const pad2 = (n) => String(n).padStart(2, "0");

function formatBucketLabel(ms, granularity, full = false) {
  const d = new Date(ms);
  const mmdd = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const hhmm = `${pad2(d.getHours())}:00`;
  if (granularity === "hour" || granularity === "3h") return full ? `${mmdd} ${hhmm}` : hhmm;
  if (granularity === "12h") return full ? `${mmdd} ${hhmm}` : mmdd;
  if (granularity === "month") return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
  return full ? `${d.getFullYear()}-${mmdd}` : mmdd;
}

function stripColumns(recent) {
  return (recent || []).map((verdict) => ({
    level: SEVERITY[verdict] || 1,
    tall: verdict === "unlisted" || verdict === "failed" ? 0.5 : 1,
    ink: `--verdict-${VERDICTS.includes(verdict) ? verdict : "unlisted"}`,
  }));
}

function stripTitle(recent) {
  if (!recent?.length) return t("board.never");
  const counts = {};
  for (const verdict of recent) counts[verdict] = (counts[verdict] || 0) + 1;
  const detail = VERDICTS.filter((v) => counts[v]).map((v) => `${t(`verdict.${v}`)} ${counts[v]}`).join(t("list.sep"));
  return t("board.recentTip", { n: recent.length, detail });
}

function verdictBar(counts, cls = "hstats-vbar") {
  const segs = VERDICT_ORDER.map((v) => [v, counts?.[v] || 0]).filter(([, n]) => n > 0);
  if (!segs.length) return h("span", { class: cls, "aria-hidden": "true" });
  return h("span", { class: cls, "aria-hidden": "true" },
    segs.map(([v, n]) => h("i", { dataset: { v }, style: { flexGrow: String(n) } })));
}

function shortUsd(usd) {
  if (!Number.isFinite(usd)) return "—";
  if (usd > 0 && usd < 0.0001) return "<$0.0001";
  const digits = usd < 0.01 ? 4 : usd < 1 ? 3 : 2;
  return `$${usd.toFixed(digits)}`;
}

function monthShort(monthIndex) {
  if (getLang() === "en") return new Date(2026, monthIndex, 1).toLocaleDateString("en-US", { month: "short" });
  return `${monthIndex + 1}月`;
}

function activeQuickTab() {
  if (!ui.verdicts.length) return "all";
  if (ui.verdicts.length === 1 && ui.verdicts[0] === "match") return "match";
  if (ui.verdicts.length === ABNORMAL_LIST.length && ABNORMAL_LIST.every((v) => ui.verdicts.includes(v))) return "abnormal";
  return "";
}

function singleDaySelected() {
  if (ui.range?.kind !== "custom" || ui.range.spec?.mode !== "days") return "";
  const { a, b, t1, t2 } = ui.range.spec;
  if (a && a === b && (!t1 || t1 === "00:00") && (!t2 || t2 === "24:00")) return a;
  return "";
}

/* ───────── 列表与统计 ───────── */
function listView(root, route) {
  if (route.query.get("group")) {
    // 从看板的路由组成员格子跳过来：筛到这个组、这个成员。
    const group = route.query.get("group");
    const member = route.query.get("member") || "";
    Object.assign(ui, { groupIds: [group], memberRefs: member ? [member] : [], providerIds: [], models: [] });
    if (route.query.get("trend") === "1") {
      ui.metric = "timeline";
      ui.chartsCollapsed = false;
    }
    history.replaceState(null, "", "#/history");
  } else if (route.query.get("provider")) {
    const provider = route.query.get("provider");
    const model = route.query.get("model") || "";
    Object.assign(ui, { providerIds: [provider], models: model ? [model] : [], groupIds: [], memberRefs: [] });
    if (route.query.get("trend") === "1") {
      ui.metric = "timeline";
      ui.chartsCollapsed = false;
    }
    history.replaceState(null, "", "#/history");
  }

  let rows = [];
  let total = 0;
  let loading = true;
  let more = false;
  let error = null;
  let aborter = null;

  let statsData = null;
  let statsLoading = true;
  let statsError = null;
  let statsAborter = null;

  let timer = 0;
  let statsTimer = 0;
  const offs = [];

  const rangeSlot = h("div", { class: "range-row" });
  const filters = h("div", { class: "filters" });
  const kpiSlot = h("div", {});
  const chartsSlot = h("div", {});
  const quickTabsSlot = h("div", {});
  const tableSlot = h("div", {});
  const pager = h("div", { class: "pager" });
  add(root, rangeSlot, filters, kpiSlot, chartsSlot, quickTabsSlot, tableSlot, pager);

  const compareBtn = button(t("history.compare"), { sm: true, icon: "compare", onClick: () => {
    const ids = [...ui.selected];
    navigate(`#/history?compare=${ids.map(encodeURIComponent).join(",")}`);
  } });
  const deleteBtn = button(t("common.delete"), { sm: true, icon: "trash", variant: "danger", onClick: async () => {
    const ids = [...ui.selected];
    const ok = await confirmDialog({ title: t("history.delete.title"), message: t("history.delete.message", { n: ids.length }), confirm: t("common.delete"), danger: true });
    if (!ok) return;
    const result = await api.deleteRuns(ids);
    ui.selected.clear();
    toast(t("history.deleted", { n: result?.deleted ?? ids.length }), "ok");
    reloadAll();
  } });
  const exportBtn = button(t("result.export"), { sm: true, icon: "download", onClick: () => exportRuns([...ui.selected]) });
  const tipWrap = (btn, align) => h("span", { class: "tip-wrap", dataset: { side: align === "center" ? "center" : "right" }, onMouseenter: align === "center" ? (event) => {
    const el = event.currentTarget;
    const rect = el.getBoundingClientRect();
    const half = (el.dataset.tip || "").length * 6.5 + 12;
    const mid = rect.left + rect.width / 2;
    el.dataset.side = mid - half < 8 ? "right" : mid + half > window.innerWidth - 8 ? "left" : "center";
  } : null }, btn);
  const compareTip = tipWrap(compareBtn, "center");

  const selectedGroups = () => ui.groupIds.map(groupById).filter(Boolean);

  const providerOptions = () => {
    const seen = new Set();
    const out = [];
    const push = (value, label) => {
      if (!value || seen.has(value)) return;
      seen.add(value);
      out.push({ value, label });
    };
    for (const p of state.providers) push(p.id, p.name);
    for (const p of state.hiddenProviders || []) push(p.id, providerRefText(p.id));
    for (const id of ui.providerIds) {
      if (providerRef(id).status === "gone") push(id, providerRefText(id));
    }
    return out;
  };

  const modelOptions = () => {
    const sources = ui.providerIds.length ? ui.providerIds.map(providerById).filter(Boolean) : state.providers;
    const seen = new Set();
    const out = [];
    const push = (id) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push({ value: id, label: id });
    };
    for (const provider of sources) {
      for (const m of provider.models || []) push(m.id);
    }
    for (const id of ui.models) push(id);
    return out;
  };

  const groupOptions = () => {
    const seen = new Set();
    const out = [];
    const push = (value, label) => {
      if (!value || seen.has(value)) return;
      seen.add(value);
      out.push({ value, label });
    };
    for (const group of state.groups) push(group.id, group.name || group.id);
    for (const id of ui.groupIds) push(id, id);
    return out;
  };

  const memberOptions = () => {
    const groups = selectedGroups();
    const multi = groups.length > 1;
    const byRef = new Map();
    for (const group of groups) {
      const gname = group.name || group.id;
      for (const member of group.members || []) {
        const existing = byRef.get(member.ref);
        if (existing) {
          if (multi && !existing.groups.includes(gname)) existing.groups.push(gname);
        } else {
          byRef.set(member.ref, { value: member.ref, label: memberLabel(member), groups: [gname] });
        }
      }
    }
    const out = [...byRef.values()].map((item) => (multi ? { value: item.value, label: item.label, sub: item.groups.join(t("list.sep")) } : { value: item.value, label: item.label }));
    for (const ref of ui.memberRefs) {
      if (!byRef.has(ref)) out.push({ value: ref, label: ref });
    }
    return out;
  };

  const verdictOptions = () => VERDICTS.map((v) => ({ value: v, label: t(`verdict.${v}`), icon: `v-${v}`, verdict: v }));
  const originOptions = () => ["manual", "schedule", "checkup"].map((v) => ({ value: v, label: t(`origin.${v}`) }));

  const providerCtrl = multiSelect({
    value: ui.providerIds, allLabel: t("filter.allProviders"), aria: t("col.provider"),
    options: providerOptions,
    onChange: (vals) => {
      ui.providerIds = vals;
      modelCtrl.sync();
      changed();
    },
  });
  const modelCtrl = multiSelect({
    value: ui.models, allLabel: t("filter.allModels"), aria: t("filter.model"),
    searchable: true, free: true, mono: true, searchPlaceholder: t("filter.model"),
    options: modelOptions,
    onChange: (vals) => {
      ui.models = vals;
      changed();
    },
  });
  const groupCtrl = multiSelect({
    value: ui.groupIds, allLabel: t("group.all"), aria: t("group.term"),
    options: groupOptions,
    onChange: (vals) => {
      ui.groupIds = vals;
      const validRefs = new Set(selectedGroups().flatMap((group) => (group.members || []).map((member) => member.ref)));
      ui.memberRefs = ui.memberRefs.filter((ref) => validRefs.has(ref));
      memberCtrl.set(ui.memberRefs);
      syncFilterVisibility();
      changed();
    },
  });
  const memberCtrl = multiSelect({
    value: ui.memberRefs, allLabel: t("group.allMembers"), aria: t("group.members"),
    options: memberOptions,
    onChange: (vals) => {
      ui.memberRefs = vals;
      changed();
    },
  });
  const verdictCtrl = multiSelect({
    value: ui.verdicts, allLabel: t("filter.allVerdicts"), aria: t("col.verdict"),
    searchable: false,
    options: verdictOptions,
    onChange: (vals) => {
      ui.verdicts = vals;
      changed();
    },
  });
  const originCtrl = multiSelect({
    value: ui.origins, allLabel: t("filter.allOrigins"), aria: t("col.origin"),
    searchable: false,
    options: originOptions,
    onChange: (vals) => {
      ui.origins = vals;
      changed();
    },
  });
  const filterCtrls = [providerCtrl, modelCtrl, groupCtrl, memberCtrl, verdictCtrl, originCtrl];

  const clearBtn = button(t("filter.clear"), { sm: true, variant: "ghost", icon: "x", onClick: () => clearAllFilters() });

  function hasActiveFilters() {
    return Boolean(ui.providerIds.length || ui.models.length || ui.groupIds.length || ui.memberRefs.length || ui.verdicts.length || ui.origins.length || !rangeIsAll(ui.range));
  }

  function clearAllFilters() {
    Object.assign(ui, { providerIds: [], models: [], groupIds: [], memberRefs: [], verdicts: [], origins: [], range: { kind: "all" } });
    paintRange();
    for (const ctrl of filterCtrls) ctrl.set([]);
    syncFilterVisibility();
    changed();
  }

  function setVerdicts(next) {
    ui.verdicts = next;
    verdictCtrl.set(next);
    changed();
  }

  function toggleTargetFilter(providerId, model) {
    const same = ui.providerIds.length === (providerId ? 1 : 0)
      && ui.models.length === (model ? 1 : 0)
      && (!providerId || ui.providerIds[0] === providerId)
      && (!model || ui.models[0] === model);
    ui.providerIds = same ? [] : (providerId ? [providerId] : []);
    ui.models = same ? [] : (model ? [model] : []);
    providerCtrl.set(ui.providerIds);
    modelCtrl.set(ui.models);
    changed();
  }

  function toggleProviderFilter(providerId) {
    const same = ui.providerIds.length === 1 && ui.providerIds[0] === providerId;
    ui.providerIds = same ? [] : [providerId];
    providerCtrl.set(ui.providerIds);
    modelCtrl.sync();
    changed();
  }

  function toggleModelFilter(model) {
    const same = ui.models.length === 1 && ui.models[0] === model;
    ui.models = same ? [] : [model];
    modelCtrl.set(ui.models);
    changed();
  }

  function toggleGroupFilter(groupId) {
    const same = ui.groupIds.length === 1 && ui.groupIds[0] === groupId;
    ui.groupIds = same ? [] : [groupId];
    const validRefs = new Set(selectedGroups().flatMap((group) => (group.members || []).map((member) => member.ref)));
    ui.memberRefs = ui.memberRefs.filter((ref) => validRefs.has(ref));
    groupCtrl.set(ui.groupIds);
    memberCtrl.set(ui.memberRefs);
    syncFilterVisibility();
    changed();
  }

  function toggleOriginFilter(origin) {
    const same = ui.origins.length === 1 && ui.origins[0] === origin;
    ui.origins = same ? [] : [origin];
    originCtrl.set(ui.origins);
    changed();
  }

  function toggleHeatmapDay(iso) {
    if (singleDaySelected() === iso) ui.range = { kind: "all" };
    else ui.range = { kind: "custom", spec: { mode: "days", a: iso, b: iso, t1: "00:00", t2: "24:00" } };
    paintRange();
    changed();
  }

  /** 清理覆盖全部历史，先展示受影响的供应商和记录数。 */
  async function cleanupOrphanedRuns() {
    const { count, providers, version } = await api.previewOrphanedRuns();
    if (!count) return toast(t("history.cleanup.empty"));
    const ok = await confirmDialog({
      title: t("history.cleanup"),
      message: t("history.cleanup.message", { n: count, names: providers.join(", ") }),
      confirm: t("common.delete"), danger: true,
    });
    if (!ok) return;
    try {
      const { deleted } = await api.deleteOrphanedRuns(version);
      ui.selected.clear();
      toast(t("history.deleted", { n: deleted }), "ok");
      reloadAll();
    } catch (err) {
      if (err.status !== 409) throw err;
      toast(t("history.cleanup.changed"), "error");
    }
  }

  function paintRange() {
    const toggleChartsBtn = button(
      t(ui.chartsCollapsed ? "history.stats.expand" : "history.stats.collapse"),
      {
        sm: true,
        icon: ui.chartsCollapsed ? "unfold" : "fold",
        variant: "ghost",
        onClick: () => {
          ui.chartsCollapsed = !ui.chartsCollapsed;
          local.set("history.chartsCollapsed", ui.chartsCollapsed ? "1" : "0");
          paintRange();
          paintCharts();
        },
      },
    );
    fill(rangeSlot,
      dateRange({ value: ui.range, onChange: (next) => {
        ui.range = next;
        changed();
      } }),
      h("span", { class: "small faint hstats-scope-hint", text: t("history.stats.scopeHint") }),
      h("span", { class: "grow" }),
      toggleChartsBtn,
      button(t("history.cleanup"), { sm: true, icon: "trash", variant: "ghost", onClick: cleanupOrphanedRuns }));
  }

  function syncFilterVisibility() {
    const showGroup = state.groups.length > 0 || ui.groupIds.length > 0;
    groupCtrl.hidden = !showGroup;
    if (!showGroup) groupCtrl.close();
    const showMember = selectedGroups().length > 0;
    memberCtrl.hidden = !showMember;
    if (!showMember) memberCtrl.close();
    clearBtn.hidden = !hasActiveFilters();
  }

  function syncFilters() {
    syncFilterVisibility();
    for (const ctrl of filterCtrls) ctrl.sync();
  }

  fill(filters,
    providerCtrl,
    modelCtrl,
    groupCtrl,
    memberCtrl,
    verdictCtrl,
    originCtrl,
    clearBtn);
  paintRange();
  syncFilters();

  function reloadAll() {
    load(true);
    loadStats(false);
  }

  function changed() {
    ui.selected.clear();
    ui.rankExpanded = false;
    syncFilterVisibility();
    reloadAll();
  }

  const baseQuery = () => {
    const out = {
      providerId: ui.providerIds,
      model: ui.models,
      groupId: ui.groupIds,
      memberRef: ui.memberRefs,
      verdict: ui.verdicts,
      origin: ui.origins,
    };
    const { from, to } = rangeBounds(ui.range);
    if (from) out.from = from;
    if (to) out.to = to;
    return out;
  };

  // 分页同时传时间和 id，保留页尾同一毫秒的其他检测记录。
  const query = (lastRow) => {
    const out = { ...baseQuery(), limit: PAGE };
    if (lastRow) {
      out.before = toMs(lastRow.createdAt);
      out.beforeId = lastRow.id;
    }
    return out;
  };

  async function loadStats(quiet) {
    statsAborter?.abort();
    statsAborter = new AbortController();
    const signal = statsAborter.signal;
    if (!quiet) {
      statsLoading = !statsData;
      statsError = null;
      paintStats();
    }
    try {
      const data = await api.runStats(baseQuery(), signal);
      if (signal.aborted) return;
      statsData = data;
      statsError = null;
      if (ui.metric === "timeline" && !(data?.timeline?.length)) ui.metric = "verdict";
    } catch (err) {
      if (err?.name === "AbortError") return;
      if (!quiet || !statsData) statsError = err;
    }
    statsLoading = false;
    paintStats();
  }

  async function load(reset) {
    aborter?.abort();
    aborter = new AbortController();
    const signal = aborter.signal;
    if (reset) {
      loading = true;
      error = null;
      paintTable();
    } else more = true;
    paintPager();
    try {
      const data = await api.listRuns(query(reset ? null : rows.at(-1)), signal);
      const list = data?.rows || [];
      rows = reset ? list : [...rows, ...list.filter((row) => !rows.some((r) => r.id === row.id))];
      total = typeof data?.total === "number" ? data.total : rows.length;
      error = null;
    } catch (err) {
      if (err?.name === "AbortError") return;
      if (reset) error = err;
      else toast(`${t("history.loadFailed")}：${err.message || err}`, "error");
    }
    loading = false;
    more = false;
    paintTable();
    paintPager();
  }

  /* ── 统计渲染：KPI / 时间序列+拆分 / 稳定性排行 / 紧凑热力图+24h / 快筛标签 ── */
  function paintStats() {
    paintKpi();
    paintCharts();
    paintQuickTabs();
    sweepLineFields();
  }

  function hasAnyHistory() {
    if (!statsData) return false;
    const heatHas = statsData.heatmap?.days && Object.keys(statsData.heatmap.days).length > 0;
    return (statsData.summary?.total || 0) > 0 || (statsData.tabs?.total || 0) > 0 || Boolean(heatHas);
  }

  function paintKpi() {
    if (statsLoading && !statsData) {
      fill(kpiSlot, h("div", { class: "hstats-kpi" }, [0, 1, 2, 3, 4].map(() => h("div", { class: "hstats-kpi-card" }, skeleton(2, [55, 80])))));
      return;
    }
    if (statsError && !statsData) {
      fill(kpiSlot, errorState(t("history.stats.loadFailed"), statsError, () => loadStats(false)));
      return;
    }
    if (!statsData || (!hasAnyHistory() && !hasActiveFilters())) {
      fill(kpiSlot, null);
      return;
    }
    const s = statsData.summary;
    const sampleRate = s.expectedSamples ? s.validSamples / s.expectedSamples : null;
    const originParts = ["schedule", "manual", "checkup"]
      .filter((k) => (s.origins?.[k] || 0) > 0)
      .map((k) => `${t(`origin.${k}`)} ${s.origins[k]}`);
    const matchRateCls = s.matchRate === null ? "" : s.matchRate >= 0.9 ? "c-match" : s.matchRate < 0.75 ? "c-mismatch" : "";
    const detailParts = [];
    if (s.counts.mismatch) detailParts.push(h("span", { class: "hstats-bad", text: `${s.counts.mismatch} ${t("verdict.mismatch")}` }));
    if (s.counts.family) detailParts.push(h("span", { class: "hstats-fam", text: `${s.counts.family} ${t("board.verdict.family")}` }));
    if (s.counts.weak) detailParts.push(h("span", { class: "hstats-warn", text: `${s.counts.weak} ${t("verdict.weak")}` }));
    if (s.counts.failed) detailParts.push(h("span", { class: "hstats-fail", text: `${s.counts.failed} ${t("verdict.failed")}` }));
    const joinNodes = (nodes) => nodes.flatMap((node, idx) => (idx ? [h("span", { class: "faint", text: " · " }), node] : [node]));

    const costInfo = historyCost(s.cost);
    const kpiBadActive = activeQuickTab() === "abnormal";
    const matchCard = h("button", {
      type: "button",
      class: "hstats-kpi-card is-btn",
      "aria-pressed": kpiBadActive ? "true" : "false",
      dataset: { help: t("history.tip.kpiMatch") },
      onClick: () => setVerdicts(kpiBadActive ? [] : [...ABNORMAL_LIST]),
    },
    h("div", { class: "hstats-kpi-label" },
      h("span", { class: "has-help", text: t("history.stats.matchRate") }),
      s.bad ? h("span", { class: "mono hstats-bad", text: t("history.stats.badN", { n: s.bad }) }) : null),
    h("div", { class: `hstats-kpi-val ${matchRateCls}` }, h("span", { text: fmtPct(s.matchRate) })),
    verdictBar(s.counts, "hstats-vbar"),
    h("div", { class: "hstats-kpi-sub" }, detailParts.length ? joinNodes(detailParts) : h("span", { class: "faint", text: t("history.stats.noAbnormal") })));

    fill(kpiSlot, h("div", { class: "hstats-kpi" },
      h("div", { class: "hstats-kpi-card" },
        h("div", { class: "hstats-kpi-label" }, helpLabel(t("history.stats.runs"), t("history.tip.kpiRuns"))),
        h("div", { class: "hstats-kpi-val" }, h("span", { text: String(s.total) }), h("small", { class: "mono faint", text: t("history.stats.finishedN", { n: s.finished }) })),
        h("div", { class: "hstats-kpi-sub" },
          sampleRate !== null ? h("span", { text: t("history.stats.validRate", { pct: fmtPct(sampleRate) }) }) : null,
          sampleRate !== null && originParts.length ? h("span", { class: "faint", text: " · " }) : null,
          originParts.length ? h("span", { text: originParts.join(" / ") }) : null)),
      matchCard,
      h("div", { class: "hstats-kpi-card" },
        h("div", { class: "hstats-kpi-label" }, helpLabel(t("history.stats.targets"), t("history.tip.kpiTargets"))),
        h("div", { class: "hstats-kpi-val" }, h("span", { text: String(s.targets) }), h("small", { class: "mono faint", text: t("history.stats.providersN", { n: s.providers }) })),
        h("div", { class: "hstats-kpi-sub" },
          s.badTargets
            ? h("span", { class: "hstats-bad", text: t("history.stats.badTargets", { n: s.badTargets }) })
            : h("span", { class: "hstats-ok", text: t("history.stats.allHealthy") }))),
      h("div", { class: "hstats-kpi-card" },
        h("div", { class: "hstats-kpi-label" }, helpLabel(t("history.stats.cost"), t("history.tip.kpiCost"))),
        h("div", { class: "hstats-kpi-val c-match", title: costInfo.title }, h("span", { text: costInfo.text })),
        h("div", { class: "hstats-kpi-sub" },
          s.cost?.avgUsd !== null && s.cost?.avgUsd !== undefined
            ? h("span", { class: "mono", text: t("history.stats.avgCost", { amount: shortUsd(s.cost.avgUsd) }) })
            : h("span", { class: "faint", text: t("history.stats.costNone") }))),
      h("div", { class: "hstats-kpi-card" },
        h("div", { class: "hstats-kpi-label" }, helpLabel(t("history.stats.confDur"), t("history.tip.kpiConfDur"))),
        h("div", { class: "hstats-kpi-val" }, h("span", { text: fmtPct(s.avgProbability) }), h("small", { class: "mono faint", text: fmtDuration(s.avgElapsedMs) })),
        h("div", { class: "hstats-kpi-sub" },
          s.lastBadAt
            ? h("span", { class: "hstats-bad", text: t("trend.lastBad", { when: relTime(s.lastBadAt) }) })
            : h("span", { class: "faint", text: t("history.stats.noBadRecord") })))));
  }

  function paintCharts() {
    if (ui.chartsCollapsed || !statsData || !hasAnyHistory()) {
      fill(chartsSlot, null);
      return;
    }
    fill(chartsSlot, h("div", { class: "stack gap-12" },
      buildHeroPanel(statsData),
      buildRankingPanel(statsData),
      buildHeatmapPanel(statsData)));
  }

  function buildHeroPanel(data) {
    const hasTimeline = Array.isArray(data.timeline) && data.timeline.length > 0;
    const metricOpts = [
      { value: "verdict", label: t("history.metric.verdict"), help: t("history.tip.metricVerdict") },
      { value: "badRate", label: t("history.metric.badRate"), help: t("history.tip.metricBadRate") },
      { value: "cost", label: t("history.metric.cost"), help: t("history.tip.metricCost") },
      { value: "duration", label: t("history.metric.duration"), help: t("history.tip.metricDur") },
    ];
    if (hasTimeline) metricOpts.push({ value: "timeline", label: t("trend.timeline"), help: t("history.tip.metricTimeline") });
    const currentMetric = metricOpts.some((o) => o.value === ui.metric) ? ui.metric : "verdict";

    const hasGroups = (state.groups.length > 0) || (data.breakdowns?.groups?.length > 0);
    const dimOpts = [
      { value: "target", label: t("history.dim.target") },
      { value: "provider", label: t("history.dim.provider") },
      { value: "model", label: t("history.dim.model") },
      ...(hasGroups ? [{ value: "group", label: t("group.term") }] : []),
      { value: "origin", label: t("col.origin") },
    ];
    const currentDim = dimOpts.some((o) => o.value === ui.dim) ? ui.dim : "target";

    const head = h("div", { class: "panel-head wrap-head" },
      segmented({
        label: t("history.metric.label"),
        value: currentMetric,
        options: metricOpts,
        onChange: (next) => {
          ui.metric = next;
          paintCharts();
          sweepLineFields();
        },
      }),
      h("span", { class: "grow" }),
      h("span", { class: "small faint", text: t("history.dim.label") }),
      segmented({
        label: t("history.dim.label"),
        value: currentDim,
        options: dimOpts,
        onChange: (next) => {
          ui.dim = next;
          paintCharts();
          sweepLineFields();
        },
      }));

    // Left chart
    let leftEl;
    if (currentMetric === "timeline" && hasTimeline) {
      const points = data.timeline;
      const readout = h("div", { class: "field-readout", text: t("trend.hoverHint") });
      const timeline = lineField({
        mode: "timeline",
        points: points.map((p) => ({
          p: p.probability,
          ink: `--verdict-${VERDICTS.includes(p.verdict) ? p.verdict : "unlisted"}`,
          level: SEVERITY[p.verdict] || 1,
        })),
        onHover: (col) => {
          const field = timeline.field;
          const index = col < 0 ? -1 : col - (field.geo?.shift || 0) + (field.shownOffset || 0);
          const p = points[index];
          readout.textContent = p ? `${fmtTime(p.t)} · ${t(`verdict.${p.verdict || "none"}`)} · ${p.topName || p.top || "—"} · ${fmtPct(p.probability)}` : t("trend.hoverHint");
        },
        onPick: (col) => {
          const field = timeline.field;
          const p = points[col - (field.geo?.shift || 0) + (field.shownOffset || 0)];
          if (p?.runId) navigate(`#/history/${encodeURIComponent(p.runId)}`);
        },
      }, { role: "img", "aria-label": t("trend.timeline.aria", { n: points.length }) });
      leftEl = h("div", { class: "hstats-chart-col" },
        h("div", { class: "field-box hstats-timeline-box" },
          timeline,
          h("div", { class: "axis" },
            h("span", { text: fmtDate(points[0].t) }),
            helpLabel("0.75 ▸", t("history.tip.threshold")),
            h("span", { text: fmtDate(points[points.length - 1].t) }))),
        readout,
        h("div", { class: "legend hstats-legend" },
          VERDICTS.map((v) => h("span", { class: "verdict", dataset: { v } }, icon(`v-${v}`, 11), h("span", { text: t(`verdict.${v}`) })))));
    } else {
      leftEl = buildBucketChart(data.series, currentMetric);
    }

    // Right breakdown
    const rightEl = buildBreakdownList(data.breakdowns, currentDim, currentMetric);

    return h("section", { class: "panel hstats-hero", "aria-label": t("history.stats.trendPanel") },
      head,
      h("div", { class: "panel-body hstats-hero-body" },
        h("div", { class: "hstats-hero-grid" }, leftEl, rightEl)));
  }

  function buildBucketChart(series, metric) {
    const buckets = series?.buckets || [];
    const gran = series?.granularity || "day";
    const hasData = buckets.some((b) => b.total > 0);
    const defaultHint = t("history.chart.hoverHint");
    const readout = h("div", { class: "field-readout mono", text: defaultHint });

    if (!buckets.length || !hasData) {
      return h("div", { class: "hstats-chart-col" },
        h("div", { class: "hstats-chart-empty small faint", text: t("history.chart.empty") }));
    }

    const valueOf = (b) => {
      if (metric === "verdict") return b.total;
      if (metric === "badRate") return b.finished ? b.badRate : 0;
      if (metric === "cost") return Number.isFinite(b.costUsd) ? b.costUsd : 0;
      return Number.isFinite(b.avgElapsedMs) ? b.avgElapsedMs / 1000 : 0;
    };
    const maxVal = Math.max(
      ...buckets.map(valueOf),
      metric === "badRate" ? 0.1 : metric === "cost" ? 0.001 : 1,
    );
    const topTick = metric === "verdict" ? String(Math.round(maxVal))
      : metric === "badRate" ? fmtPct(maxVal, 0)
      : metric === "cost" ? shortUsd(maxVal)
      : `${maxVal.toFixed(maxVal < 10 ? 1 : 0)}s`;

    const describeBucket = (b) => {
      const label = formatBucketLabel(b.start, gran, true);
      if (!b.total) return `${label} · 0`;
      const parts = [label, t("history.stats.runsN", { n: b.total })];
      if (b.finished) {
        const vParts = [];
        if (b.counts.match) vParts.push(`${t("verdict.match")} ${b.counts.match}`);
        if (b.counts.mismatch) vParts.push(`${t("verdict.mismatch")} ${b.counts.mismatch}`);
        if (b.counts.family) vParts.push(`${t("board.verdict.family")} ${b.counts.family}`);
        if (b.counts.weak) vParts.push(`${t("verdict.weak")} ${b.counts.weak}`);
        if (b.counts.failed) vParts.push(`${t("verdict.failed")} ${b.counts.failed}`);
        if (vParts.length) parts.push(vParts.join(" / "));
        if (b.bad) parts.push(`${t("board.badRate")} ${fmtPct(b.badRate)}`);
      }
      if (Number.isFinite(b.costUsd)) parts.push(shortUsd(b.costUsd));
      if (Number.isFinite(b.avgElapsedMs)) parts.push(fmtDuration(b.avgElapsedMs));
      return parts.join(" · ");
    };

    const cols = buckets.map((b) => {
      const val = valueOf(b);
      const pct = maxVal > 0 ? Math.min(100, (val / maxVal) * 100) : 0;
      let stackEl = null;
      if (metric === "verdict" && b.total > 0) {
        const segs = [];
        const other = Math.max(0, b.total - b.finished);
        for (const v of VERDICT_ORDER) {
          const n = b.counts?.[v] || 0;
          if (n > 0) segs.push(h("span", { class: "hstats-seg", dataset: { v }, style: { flexGrow: String(n) } }));
        }
        if (other > 0) segs.push(h("span", { class: "hstats-seg", dataset: { v: "none" }, style: { flexGrow: String(other) } }));
        stackEl = h("div", { class: "hstats-bar-stack", style: { height: `${Math.max(2, pct)}%` } }, segs);
      } else if (val > 0) {
        const cls = metric === "badRate" ? "is-bad" : metric === "cost" ? "is-cost" : "is-dur";
        stackEl = h("div", { class: `hstats-bar-stack ${cls}`, style: { height: `${Math.max(2, pct)}%` } });
      }
      const col = h("div", { class: `hstats-bar-col${b.total ? "" : " is-empty"}` }, stackEl);
      col.addEventListener("pointerenter", () => {
        readout.textContent = describeBucket(b);
      });
      return col;
    });

    const barsWrap = h("div", { class: "hstats-bars" },
      h("div", { class: "hstats-gridline top" }, h("span", { class: "mono", text: topTick })),
      h("div", { class: "hstats-gridline mid" }),
      cols);
    barsWrap.addEventListener("pointerleave", () => {
      readout.textContent = defaultHint;
    });

    // Axis ticks (up to 5 evenly spaced labels)
    const tickIndexes = buckets.length <= 5
      ? buckets.map((_, i) => i)
      : [0, Math.floor((buckets.length - 1) * 0.25), Math.floor((buckets.length - 1) * 0.5), Math.floor((buckets.length - 1) * 0.75), buckets.length - 1];
    const axis = h("div", { class: "axis" }, [...new Set(tickIndexes)].map((i) => h("span", { text: formatBucketLabel(buckets[i].start, gran, false) })));

    const legend = metric === "verdict"
      ? h("div", { class: "hstats-legend" },
        ["match", "weak", "family", "mismatch", "failed"].map((v) => h("span", { class: "hstats-leg-item" },
          h("i", { dataset: { v } }), h("span", { text: v === "family" ? t("board.verdict.family") : t(`verdict.${v}`) }))))
      : null;

    return h("div", { class: "hstats-chart-col" },
      h("div", { class: "field-box hstats-bar-box" }, barsWrap, axis),
      readout,
      legend);
  }

  function buildBreakdownList(breakdowns, dim, metric) {
    const raw = dim === "provider" ? (breakdowns?.providers || [])
      : dim === "model" ? (breakdowns?.models || [])
      : dim === "group" ? (breakdowns?.groups || [])
      : dim === "origin" ? (breakdowns?.origins || [])
      : (breakdowns?.targets || []);

    if (!raw.length) {
      return h("div", { class: "hstats-bk-empty small faint", text: t("history.chart.empty") });
    }

    const sorted = [...raw].sort((a, b) => {
      if (metric === "cost") return (b.cost?.usd ?? -1) - (a.cost?.usd ?? -1) || b.total - a.total;
      if (metric === "duration") return (b.avgElapsedMs ?? -1) - (a.avgElapsedMs ?? -1) || b.total - a.total;
      if (metric === "badRate") return (b.badRate - a.badRate) || (b.bad - a.bad) || (b.total - a.total);
      return (b.bad - a.bad) || (b.total - a.total);
    });

    const isItemSelected = (it) => {
      if (dim === "provider") return ui.providerIds.length === 1 && ui.providerIds[0] === it.providerId;
      if (dim === "model") return ui.models.length === 1 && ui.models[0] === it.model;
      if (dim === "group") return ui.groupIds.length === 1 && ui.groupIds[0] === it.groupId;
      if (dim === "origin") return ui.origins.length === 1 && ui.origins[0] === it.origin;
      return ui.providerIds.length === 1 && ui.providerIds[0] === it.providerId && ui.models.length === 1 && ui.models[0] === it.model;
    };

    const nameOf = (it) => {
      if (dim === "provider") return it.providerName || it.providerId || "—";
      if (dim === "model") return it.model || "—";
      if (dim === "group") return it.groupName || it.groupId || "—";
      if (dim === "origin") return t(`origin.${it.origin || "manual"}`);
      return `${it.providerName || it.providerId || "—"} · ${it.model || "—"}`;
    };

    const metricEl = (it) => {
      if (metric === "cost") {
        const c = historyCost(it.cost);
        return h("span", { class: "hstats-bk-val mono", text: c.text, title: c.title });
      }
      if (metric === "duration") {
        return h("span", { class: "hstats-bk-val mono", text: fmtDuration(it.avgElapsedMs) });
      }
      if (it.bad > 0) {
        return h("span", {
          class: "hstats-bk-val mono hstats-bad has-help",
          text: `${fmtPct(it.badRate)} ${t("history.stats.badShort")}`,
          dataset: { help: t("history.tip.bkBadRate", { bad: it.bad, finished: it.finished }) },
        });
      }
      return h("span", {
        class: `hstats-bk-val mono hstats-ok${it.finished ? " has-help" : ""}`,
        text: it.finished ? fmtPct(it.matchRate) : "—",
        dataset: it.finished ? { help: t("history.tip.bkMatchRate", { match: it.counts?.match || 0, finished: it.finished }) } : null,
      });
    };

    const items = sorted.map((it) => {
      const name = nameOf(it);
      const selected = isItemSelected(it);
      const costText = Number.isFinite(it.cost?.usd) ? shortUsd(it.cost.usd) : "";
      const metaParts = [t("history.stats.runsN", { n: it.total })];
      if (it.bad) metaParts.push(t("history.stats.badN", { n: it.bad }));
      else if (it.abnormal) metaParts.push(t("history.stats.abnormalN", { n: it.abnormal }));
      if (it.avgProbability !== null) metaParts.push(fmtPct(it.avgProbability));
      if (costText) metaParts.push(costText);

      const btn = h("button", {
        type: "button",
        class: `hstats-bk-item${selected ? " is-selected" : ""}`,
        "aria-pressed": selected ? "true" : "false",
        onClick: () => {
          if (dim === "provider") toggleProviderFilter(it.providerId);
          else if (dim === "model") toggleModelFilter(it.model);
          else if (dim === "group") toggleGroupFilter(it.groupId);
          else if (dim === "origin") toggleOriginFilter(it.origin);
          else toggleTargetFilter(it.providerId, it.model);
        },
      },
      h("div", { class: "hstats-bk-top" },
        h("span", { class: `hstats-bk-name ellipsis${dim === "model" ? " mono" : ""}`, text: name, title: name }),
        metricEl(it)),
      verdictBar(it.counts, "hstats-vbar sm"),
      h("div", { class: "hstats-bk-meta mono" }, metaParts.map((text, idx) => h("span", { class: idx === 1 && it.bad ? "hstats-bad" : "", text }))));
      return btn;
    });

    return h("div", { class: "hstats-bk-list" }, items);
  }

  function buildRankingPanel(data) {
    const source = ui.rankDim === "provider" ? (data.breakdowns?.providers || []) : (data.breakdowns?.targets || []);
    if (!source.length) return null;

    let list = ui.rankOnlyBad ? source.filter((it) => it.bad > 0 || it.abnormal > 0) : [...source];
    const dir = ui.rankSortDir === "asc" ? 1 : -1;
    const sortVal = (it) => {
      if (ui.rankSort === "total") return it.total;
      if (ui.rankSort === "conf") return it.avgProbability ?? -1;
      if (ui.rankSort === "dur") return it.avgElapsedMs ?? -1;
      if (ui.rankSort === "cost") return it.cost?.usd ?? -1;
      return it.badRate;
    };
    list.sort((a, b) => (sortVal(a) - sortVal(b)) * dir || (b.bad - a.bad) || (b.total - a.total));

    const onlyBadBtn = button(t("board.onlyAbnormal"), {
      sm: true,
      variant: ui.rankOnlyBad ? "primary" : "",
      help: t("history.tip.rankOnlyBad"),
      onClick: () => {
        ui.rankOnlyBad = !ui.rankOnlyBad;
        paintCharts();
        sweepLineFields();
      },
    });
    onlyBadBtn.setAttribute("aria-pressed", ui.rankOnlyBad ? "true" : "false");

    const head = h("div", { class: "panel-head wrap-head" },
      h("h2", { class: "panel-title", text: t("history.rank.title") }),
      h("span", { class: "mono small faint", text: String(list.length) }),
      h("span", { class: "small faint hstats-rank-hint", text: t("history.rank.hint") }),
      h("span", { class: "grow" }),
      onlyBadBtn,
      segmented({
        label: t("history.dim.label"),
        value: ui.rankDim,
        options: [
          { value: "target", label: t("history.dim.target") },
          { value: "provider", label: t("history.dim.provider") },
        ],
        onChange: (next) => {
          ui.rankDim = next;
          ui.rankExpanded = false;
          paintCharts();
          sweepLineFields();
        },
      }));

    const sortTh = (key, label, num = true, tip = "") => {
      const active = ui.rankSort === key;
      const arrow = active ? (ui.rankSortDir === "desc" ? " ↓" : " ↑") : "";
      return h("th", { class: `${num ? "num " : ""}hstats-sort-th${active ? " is-active" : ""}` },
        h("button", {
          type: "button",
          class: "hstats-sort-btn",
          dataset: tip ? { help: tip } : null,
          onClick: () => {
            if (ui.rankSort === key) ui.rankSortDir = ui.rankSortDir === "desc" ? "asc" : "desc";
            else {
              ui.rankSort = key;
              ui.rankSortDir = "desc";
            }
            paintCharts();
            sweepLineFields();
          },
        }, h("span", { class: tip ? "has-help" : null, text: label }), arrow || null));
    };

    const isProviderMode = ui.rankDim === "provider";
    const shown = ui.rankExpanded ? list : list.slice(0, RANK_COLLAPSED);

    const bodyRows = shown.map((it) => {
      const lastV = it.last?.verdict || "";
      const strip = lineField({
        mode: "strip",
        slots: 12,
        columns: stripColumns(it.recent),
        ink: `--verdict-${lastV && VERDICTS.includes(lastV) ? lastV : "unlisted"}`,
        pad: 2,
        seg: 4,
      });
      strip.title = stripTitle(it.recent);

      const isSel = isProviderMode
        ? (ui.providerIds.length === 1 && ui.providerIds[0] === it.providerId)
        : (ui.providerIds.length === 1 && ui.providerIds[0] === it.providerId && ui.models.length === 1 && ui.models[0] === it.model);

      const targetCell = isProviderMode
        ? h("td", {},
          h("span", { class: "hstats-rank-prov", text: it.providerName || it.providerId || "—" }),
          h("span", { class: "chip", style: "margin-left:6px", dataset: { help: t("history.tip.rankModels") }, text: t("history.rank.modelsN", { n: it.modelsCount || 0 }) }))
        : h("td", {},
          h("span", { class: "hstats-rank-prov", text: it.providerName || it.providerId || "—" }),
          h("span", { class: "faint", text: " · " }),
          h("span", { class: "mono", text: it.model || "—" }));

      const extraCell = isProviderMode
        ? h("td", { class: "mono small" },
          it.badModelsCount
            ? h("span", { class: "hstats-bad", text: t("history.stats.badTargets", { n: it.badModelsCount }) })
            : h("span", { class: "faint", text: t("history.stats.allHealthy") }))
        : (() => {
          const topName = it.topModel?.name || it.topModel?.id || "—";
          const diff = Boolean(it.topModel?.id && it.model && it.topModel.id !== it.model && it.bad > 0);
          return h("td", { class: `mono small ellipsis${diff ? " hstats-bad" : " muted"}`, text: topName, title: it.topModel ? `${topName} (${it.topModel.count})` : "" });
        })();

      const costInfo = historyCost(it.cost);
      const canDetect = !isProviderMode && Boolean(it.providerId && it.model && providerById(it.providerId));
      const tr = h("tr", {
        class: `clickable${it.bad ? " is-bad-row" : ""}${isSel ? " is-selected-row" : ""}`,
      },
      targetCell,
      h("td", { class: "hstats-strip-cell" }, strip),
      extraCell,
      h("td", { class: "num mono nowrap" },
        it.bad ? h("span", { class: "hstats-bad", text: String(it.bad) }) : h("span", { class: "faint", text: "0" }),
        h("span", { class: "faint", text: ` / ${it.finished}` })),
      h("td", { class: `num mono nowrap ${it.bad ? "hstats-bad" : "hstats-ok"}`, style: "font-weight:600", text: it.finished ? fmtPct(it.badRate) : "—" }),
      h("td", { class: "num mono nowrap", text: fmtPct(it.avgProbability) }),
      h("td", { class: "num mono nowrap muted", text: fmtDuration(it.avgElapsedMs) }),
      h("td", { class: "num mono nowrap", ...costInfo }),
      h("td", { class: "tight" },
        canDetect
          ? h("a", {
            class: "btn btn-ghost btn-icon board-act",
            href: `#/detect?provider=${encodeURIComponent(it.providerId)}&model=${encodeURIComponent(it.model)}`,
            title: t("board.detect"),
            "aria-label": t("board.detect"),
          }, icon("detect", 13))
          : null));

      tr.addEventListener("click", (event) => {
        if (event.target.closest("a,button")) return;
        if (isProviderMode) toggleProviderFilter(it.providerId);
        else toggleTargetFilter(it.providerId, it.model);
      });
      return tr;
    });

    const tableEl = list.length
      ? h("div", { class: "hstats-rank-scroll" },
        h("table", { class: "tbl hstats-rank-tbl" },
          h("thead", {}, h("tr", {},
            h("th", { text: t(isProviderMode ? "col.provider" : "board.col.target") }),
            h("th", {}, helpLabel(t("board.col.recent"), t("history.tip.rankRecent"))),
            h("th", {}, helpLabel(
              t(isProviderMode ? "history.rank.abnormalModels" : "history.rank.topModel"),
              t(isProviderMode ? "history.tip.rankAbnormalModels" : "history.tip.rankTopModel"),
            )),
            sortTh("total", t("history.rank.badTotal"), true, t("history.tip.rankBadTotal")),
            sortTh("badRate", t("board.badRate"), true, t("history.tip.rankBadRate")),
            sortTh("conf", t("history.rank.avgConf"), true, t("history.tip.rankAvgConf")),
            sortTh("dur", t("history.rank.avgDur"), true, t("history.tip.rankAvgDur")),
            sortTh("cost", t("col.cost"), true, t("history.tip.rankCost")),
            h("th", { class: "tight" }))),
          h("tbody", {}, bodyRows)))
      : h("div", { class: "hstats-rank-empty small faint", text: t("board.noAbnormal") });

    const moreFoot = list.length > RANK_COLLAPSED
      ? h("button", {
        type: "button",
        class: "btn btn-ghost btn-sm hstats-rank-more",
        text: ui.rankExpanded ? t("history.rank.collapse") : t("history.rank.showAll", { n: list.length }),
        onClick: () => {
          ui.rankExpanded = !ui.rankExpanded;
          paintCharts();
          sweepLineFields();
        },
      })
      : null;

    return h("section", { class: "panel hstats-rank", "aria-label": t("history.rank.title") }, head, tableEl, moreFoot);
  }

  /* ── 紧凑「时间规律」卡片：75px 高 52 周日历热力图 + 24 小时异常分布 ── */
  function buildHeatmapPanel(data) {
    const heat = data.heatmap;
    const hours = data.hours || [];
    const daysMap = heat?.days || {};
    const weeks = heat?.weeks || 52;
    const defaultHint = t("history.heat.hint");
    const readout = h("span", { class: "small faint mono ellipsis hstats-heat-readout", text: defaultHint });

    const legendEl = h("span", { class: "hstats-heat-legend", dataset: { m: ui.heatMetric }, "aria-hidden": "true" },
      h("span", { class: "faint", text: t("history.heat.less") }),
      [0, 1, 2, 3, 4].map((lvl) => h("i", { dataset: { lvl: String(lvl) } })),
      h("span", { class: "faint", text: t("history.heat.more") }));

    const head = h("div", { class: "panel-head hstats-heat-head" },
      h("h2", { class: "panel-title", text: t("history.heat.title") }),
      readout,
      h("span", { class: "grow" }),
      legendEl,
      segmented({
        label: t("history.heat.title"),
        value: ui.heatMetric,
        options: [
          { value: "bad", label: t("history.heat.bad"), help: t("history.tip.heatBad") },
          { value: "total", label: t("history.heat.total"), help: t("history.tip.heatTotal") },
          { value: "cost", label: t("history.metric.cost"), help: t("history.tip.heatCost") },
        ],
        onChange: (next) => {
          ui.heatMetric = next;
          paintCharts();
          sweepLineFields();
        },
      }));

    // Left: 52-week 7x9px compact grid
    const valOfDay = (cell) => {
      if (!cell) return 0;
      if (ui.heatMetric === "bad") return cell.bad || 0;
      if (ui.heatMetric === "cost") return cell.costUsd || 0;
      return cell.total || 0;
    };
    const maxDay = Math.max(0, ...Object.values(daysMap).map(valOfDay));
    const levelOfDay = (v) => {
      if (!(v > 0) || !(maxDay > 0)) return 0;
      const ratio = v / maxDay;
      if (ratio <= 0.25) return 1;
      if (ratio <= 0.5) return 2;
      if (ratio <= 0.75) return 3;
      return 4;
    };

    const [sy, sm, sd] = (heat?.startDate || fmtDate(Date.now())).split("-").map(Number);
    const startDate = new Date(sy, (sm || 1) - 1, sd || 1);
    const endIso = heat?.endDate || fmtDate(Date.now());
    const activeDay = singleDaySelected();

    const dayNodes = [];
    const monthLabels = [];
    let lastMonth = -1;
    let lastLabelCol = -4;

    for (let w = 0; w < weeks; w++) {
      for (let d = 0; d < 7; d++) {
        const cur = new Date(startDate);
        cur.setDate(startDate.getDate() + w * 7 + d);
        const iso = `${cur.getFullYear()}-${pad2(cur.getMonth() + 1)}-${pad2(cur.getDate())}`;
        if (d === 0 || cur.getDate() === 1) {
          const m = cur.getMonth();
          if (m !== lastMonth && w - lastLabelCol >= 3) {
            monthLabels.push(h("span", { style: { left: `${w * 11}px` }, text: monthShort(m) }));
            lastMonth = m;
            lastLabelCol = w;
          }
        }
        if (iso > endIso) {
          dayNodes.push(h("span", { class: "hstats-cal-blank", "aria-hidden": "true" }));
          continue;
        }
        const info = daysMap[iso];
        const v = valOfDay(info);
        const lvl = levelOfDay(v);
        const tip = info
          ? `${iso} · ${t("history.stats.runsN", { n: info.total })}${info.bad ? ` · ${t("history.stats.badN", { n: info.bad })}` : ""}${info.costUsd > 0 ? ` · ${shortUsd(info.costUsd)}` : ""}`
          : `${iso} · 0`;
        const cellBtn = h("button", {
          type: "button",
          class: `hstats-cal-day${activeDay === iso ? " is-active" : ""}`,
          dataset: { lvl: String(lvl), m: ui.heatMetric, ...(info?.total ? { has: "1" } : {}) },
          "aria-label": tip,
          title: tip,
          onClick: () => toggleHeatmapDay(iso),
        });
        cellBtn.addEventListener("pointerenter", () => {
          readout.textContent = tip;
        });
        dayNodes.push(cellBtn);
      }
    }

    const calGrid = h("div", { class: "hstats-cal-grid", dataset: { m: ui.heatMetric } }, dayNodes);
    calGrid.addEventListener("pointerleave", () => {
      readout.textContent = defaultHint;
    });
    const calCol = h("div", { class: "hstats-cal-col" },
      h("div", { class: "hstats-cal-scroll" },
        h("div", { class: "hstats-cal-inner" },
          h("div", { class: "hstats-cal-months", style: { width: `${weeks * 11 - 2}px` } }, monthLabels),
          calGrid)));

    // Right: 24-hour distribution matching exact ~91px height
    let peakHour = -1;
    let peakRate = 0;
    for (let i = 0; i < 24; i++) {
      const item = hours[i];
      if (!item || !item.bad || !item.total) continue;
      const rate = item.bad / item.total;
      if (rate > peakRate || (rate === peakRate && item.bad > (hours[peakHour]?.bad || 0))) {
        peakRate = rate;
        peakHour = i;
      }
    }
    const hourField = lineField({
      mode: "hours",
      hours,
      onHover: (col) => {
        const item = hours[col];
        readout.textContent = col >= 0 && item
          ? t("trend.hours.readout", { h: pad2(col), total: item.total || 0, bad: item.bad || 0 })
          : defaultHint;
      },
    }, { role: "img", "aria-label": t("trend.hours") });

    const hoursCol = h("div", { class: "hstats-hours-col" },
      h("div", { class: "hstats-hours-head" },
        helpLabel(t("trend.hours"), t("history.tip.hours"), "label"),
        peakHour >= 0
          ? h("span", { class: "mono small hstats-bad", text: t("history.heat.peak", { h: pad2(peakHour), pct: fmtPct(peakRate, 0) }) })
          : h("span", { class: "small faint", text: t("history.stats.noAbnormal") })),
      h("div", { class: "field-box hstats-hours-box" },
        hourField,
        h("div", { class: "axis" },
          h("span", { text: "00" }), h("span", { text: "06" }), h("span", { text: "12" }), h("span", { text: "18" }), h("span", { text: "23" }))));

    return h("section", { class: "panel hstats-heat", "aria-label": t("history.heat.title") },
      head,
      h("div", { class: "panel-body hstats-heat-body" },
        h("div", { class: "hstats-heat-grid" }, calCol, hoursCol)));
  }

  function paintQuickTabs() {
    if (!statsData || (!hasAnyHistory() && !hasActiveFilters())) {
      fill(quickTabsSlot, null);
      return;
    }
    const tb = statsData.tabs || { total: 0, abnormal: 0, match: 0 };
    const active = activeQuickTab();
    const tabBtn = (kind, label, count, share, tip, cls = "") => h("button", {
      type: "button",
      class: `hstats-qtab${cls ? ` ${cls}` : ""}`,
      dataset: { kind, ...(tip ? { help: tip } : {}) },
      "aria-pressed": active === kind ? "true" : "false",
      onClick: () => {
        if (kind === "all") setVerdicts([]);
        else if (kind === "abnormal") setVerdicts(active === "abnormal" ? [] : [...ABNORMAL_LIST]);
        else setVerdicts(active === "match" ? [] : ["match"]);
      },
    },
    h("div", { class: "hstats-qtab-left" },
      h("span", { class: `small muted${tip ? " has-help" : ""}`, text: label }),
      h("span", { class: "hstats-qtab-n", text: String(count) })),
    share !== null ? h("span", { class: "small mono faint", text: fmtPct(share) }) : null);

    fill(quickTabsSlot, h("div", { class: "hstats-qtabs", role: "group", "aria-label": t("col.verdict") },
      tabBtn("all", t("history.tab.all"), tb.total, tb.total ? 1 : null, t("history.tip.tabAll")),
      tabBtn("abnormal", t("history.tab.abnormal"), tb.abnormal, tb.total ? tb.abnormal / tb.total : null, t("history.tip.tabAbnormal"), "is-bad"),
      tabBtn("match", t("history.tab.match"), tb.match, tb.total ? tb.match / tb.total : null, t("history.tip.tabMatch"), "is-match")));
  }

  function paintSelection() {
    const n = ui.selected.size;
    // 停止、失败的记录没有排名，对比时那一侧只会是空的，所以不让选。
    const emptySelected = [...ui.selected].some((id) => {
      const row = rows.find((item) => item.id === id);
      return row && !row.top;
    });
    compareBtn.disabled = n !== 2 || emptySelected;
    compareTip.dataset.tip = emptySelected ? t("history.compare.noResult") : n === 2 ? "" : t("history.compare.need");
    deleteBtn.disabled = n === 0;
    exportBtn.disabled = n === 0;
    deleteBtn.querySelector("span").textContent = n ? `${t("common.delete")} (${n})` : t("common.delete");
  }

  function paintPager() {
    if (loading || error || !rows.length) {
      pager.replaceChildren();
      return;
    }
    const moreBtn = rows.length < total ? button(t("history.more"), { sm: true, onClick: () => load(false) }) : null;
    if (moreBtn && more) moreBtn.classList.add("is-busy");
    fill(pager, h("span", { class: "mono", text: t("history.count", { n: rows.length, total }) }), moreBtn);
  }

  function paintTable() {
    paintSelection();
    if (loading) {
      fill(tableSlot, skeleton(10, [12, 14, 22, 10, 12, 16]));
      return;
    }
    if (error) {
      fill(tableSlot, errorState(t("history.loadFailed"), error, () => load(true)));
      return;
    }
    if (!rows.length) {
      const filtered = hasActiveFilters();
      fill(tableSlot, empty(filtered ? t("history.noMatch") : t("history.empty"),
        filtered ? button(t("filter.clear"), { onClick: clearAllFilters })
          : h("a", { class: "btn btn-primary", href: "#/detect", text: t("history.goDetect") }), "history"));
      return;
    }
    const allBox = h("input", { type: "checkbox", class: "check", "aria-label": t("history.selectAll") });
    allBox.checked = rows.every((row) => ui.selected.has(row.id));
    allBox.indeterminate = !allBox.checked && rows.some((row) => ui.selected.has(row.id));
    allBox.addEventListener("change", () => {
      if (allBox.checked) for (const row of rows) ui.selected.add(row.id);
      else ui.selected.clear();
      paintTable();
    });
    const tableToolbar = h("div", { class: "hstats-table-bar" },
      h("span", { class: "mono small muted", text: t("history.count", { n: rows.length, total }) }),
      h("span", { class: "grow" }),
      h("span", { class: "toolbar-actions" }, compareTip, exportBtn, deleteBtn));
    const body = h("tbody", {}, rows.map((row) => rowEl(row, allBox)));
    fill(tableSlot, h("section", { class: "panel hstats-table-panel" },
      tableToolbar,
      h("div", { class: "hstats-table-scroll" },
        h("table", { class: "tbl tbl-runs" },
          h("thead", {}, h("tr", {},
            h("th", { class: "tight" }, h("span", { class: "check-hit" }, allBox)),
            h("th", { text: t("col.time") }), h("th", { text: t("col.provider") }), h("th", { text: t("col.model") }),
            h("th", { text: t("col.apiClient") }),
            h("th", {}, helpLabel(t("col.verdict"), t("col.tip.verdict"))),
            h("th", {}, helpLabel(t("col.top"), t("col.tip.top"))),
            h("th", {}, helpLabel(t("col.confidence"), t("col.tip.confidence"))),
            h("th", { class: "num" }, helpLabel(t("col.validSamples"), t("col.tip.validSamples"))),
            h("th", { class: "num", text: t("col.duration") }),
            h("th", { class: "num" }, helpLabel(t("col.cost"), t("history.cost.source"))),
            h("th", { text: t("col.origin") }))),
          body))));
  }

  function rowEl(row, allBox) {
    const box = h("input", { type: "checkbox", class: "check", checked: ui.selected.has(row.id), "aria-label": t("history.selectRow", { model: row.model }) });
    box.addEventListener("change", () => {
      if (box.checked) ui.selected.add(row.id);
      else ui.selected.delete(row.id);
      allBox.checked = rows.every((r) => ui.selected.has(r.id));
      allBox.indeterminate = !allBox.checked && rows.some((r) => ui.selected.has(r.id));
      tr.setAttribute("aria-selected", box.checked ? "true" : "false");
      paintSelection();
    });
    const active = row.status === "running" || row.status === "queued";
    const samplesTotal = (row.rounds || 1) * 3;
    const tr = h("tr", { class: "clickable", "aria-selected": ui.selected.has(row.id) ? "true" : "false" },
      h("td", { class: "tight" }, h("label", { class: "check-hit" }, box)),
      h("td", { class: "mono" }, h("a", { href: `#/history/${encodeURIComponent(row.id)}`, text: fmtTime(row.createdAt), title: fmtTime(row.createdAt, { seconds: true }), style: "color:inherit" })),
      h("td", {}, row.groupId ? [h("span", { class: "chip", text: row.groupName || row.groupId, title: t("group.heading", { name: row.groupName || row.groupId }) }), " "] : null, row.providerName || row.providerId || "—"),
      h("td", { class: "mono", text: row.model, title: row.model }),
      h("td", { class: "muted", text: `${apiShort(row.api)} · ${clientLabel(row.client)}` }),
      h("td", {}, active ? statusBadge(row.status, t(`run.status.${row.status}`)) : row.verdict ? verdictBadge(row.verdict, protocolIssueOf(row) ? t("result.protocolBadge") : null) : statusBadge(row.status, t(`run.status.${row.status}`))),
      h("td", { text: row.topName || row.top || "—", title: row.top || "" }),
      h("td", {}, row.probability === null || row.probability === undefined ? h("span", { class: "faint", text: "—" }) : [ticks(row.probability, { count: 12, height: 10, pitch: 4 }), h("span", { class: "mono", text: fmtPct(row.probability) })]),
      h("td", { class: "num", text: `${row.validSamples ?? 0}/${samplesTotal}` }),
      h("td", { class: "num", text: fmtDuration(row.elapsedMs) }),
      h("td", { class: "num nowrap", ...historyCost(row.cost) }),
      h("td", { class: "muted", text: t(`origin.${row.origin || "manual"}`) }));
    tr.addEventListener("click", (event) => {
      if (event.target.closest("input,label,a,button")) return;
      navigate(`#/history/${encodeURIComponent(row.id)}`);
    });
    return tr;
  }

  offs.push(on("row", (row) => {
    if (!row || !row.id) return;
    const at = rows.findIndex((r) => r.id === row.id);
    if (row.deleted) {
      if (at >= 0) {
        rows.splice(at, 1);
        ui.selected.delete(row.id);
        total = Math.max(0, total - 1);
      }
    } else if (at >= 0) {
      rows[at] = row;
    } else {
      // 新记录：符合当前筛选就放到最前面。
      const ok = (!ui.providerIds.length || ui.providerIds.includes(row.providerId))
        && (!ui.models.length || ui.models.includes(row.model))
        && (!ui.groupIds.length || ui.groupIds.includes(row.groupId))
        && (!ui.memberRefs.length || ui.memberRefs.includes(row.memberRef))
        && (!ui.verdicts.length || ui.verdicts.includes(row.verdict))
        && (!ui.origins.length || ui.origins.includes(row.origin));
      const { from, to } = rangeBounds(ui.range);
      if (ok && (!from || toMs(row.createdAt) >= from) && (!to || toMs(row.createdAt) < to)) {
        rows.unshift(row);
        total += 1;
      }
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!loading && !error) {
        paintTable();
        paintPager();
      }
    }, 300);
    clearTimeout(statsTimer);
    statsTimer = setTimeout(() => loadStats(true), 600);
  }));
  offs.push(on("providers", syncFilters));

  paintTable();
  reloadAll();

  return () => {
    aborter?.abort();
    statsAborter?.abort();
    clearTimeout(timer);
    clearTimeout(statsTimer);
    for (const ctrl of filterCtrls) ctrl.close();
    for (const off of offs) off();
    sweepLineFields();
  };
}

/* ───────── 详情 ───────── */
function detailView(root, id) {
  let run = null;
  let roundAt = 0;
  const offs = [];
  const head = h("div", {});
  const body = h("div", { class: "stack gap-16" }, skeleton(6));
  add(root, h("div", {}, h("a", { class: "btn btn-ghost btn-sm", href: "#/history" }, icon("left", 14), h("span", { text: t("history.back") }))), head, body);

  const result = resultPanel({ readOnly: true });
  const edits = new Map();
  const pending = new Set();
  const slotKey = (at, index) => `${at}:${index}`;
  function failedAttempt(at, index) {
    const round = run?.rounds?.[at];
    const sample = round?.samples?.[index];
    const challenge = round?.challenges?.[index];
    return challenge?.prompt && isFailedSample(sample) ? `${challenge.id}:${sample.startedAt}` : null;
  }
  function replacement(at, index) {
    const edit = edits.get(slotKey(at, index));
    return edit && edit.attempt === failedAttempt(at, index) ? edit.challenge : null;
  }
  const canEdit = (index) => !state.engineError && !pending.has(slotKey(roundAt, index)) && Boolean(failedAttempt(roundAt, index));
  const actions = {
    canSwap: canEdit,
    canResample: (index) => canEdit(index) && Boolean(providerById(run.target?.providerId)),
    swapPrompt: (index) => editSample(index, true),
    resample: (index) => editSample(index, false),
  };
  const cards = [0, 1, 2].map((index) => sampleCard({ index, readOnly: true, actions }));
  const roundSlot = h("div", {});
  const requestSlot = h("div", {});
  let built = false;
  let roundCount = -1;

  async function editSample(index, swap) {
    if (!(swap ? actions.canSwap(index) : actions.canResample(index))) return;
    const at = roundAt;
    const round = run.rounds[at];
    const key = slotKey(at, index);
    const attempt = failedAttempt(at, index);
    pending.add(key);
    cards[index].refreshActions();
    try {
      if (swap) {
        const shown = round.challenges.map((challenge, slot) => replacement(at, slot) || challenge);
        const [challenge] = await requestPrompts(shown, index);
        if (failedAttempt(at, index) === attempt) edits.set(key, { attempt, challenge });
      } else {
        const challenge = replacement(at, index);
        const previous = state.runs.get(id);
        const updated = await api.resample(id, { round: round.index ?? at, index, ...(challenge ? { challenge } : {}) });
        if (updated?.id && state.runs.get(id) === previous) setRun(updated);
      }
    } finally {
      pending.delete(key);
      paintCards();
    }
  }

  function paintCards() {
    const round = run?.rounds?.[roundAt];
    cards.forEach((card, index) => {
      const edit = replacement(roundAt, index);
      const sample = round?.samples?.[index];
      card.update({ challenge: edit || round?.challenges?.[index], sample: edit ? null : sample,
        readOnly: !isFailedSample(sample) && !isLiveStatus(sampleStatus(sample)) });
    });
  }

  function paint() {
    if (!run) return;
    const active = isActive(run);
    fill(head, h("div", { class: "detail-head" },
      h("div", { class: "stack gap-4 grow" },
        h("h2", {}, h("span", { text: run.target?.providerName || "—" }), h("span", { class: "faint", text: " · " }), h("span", { text: run.target?.model || "—" })),
        h("div", { class: "row wrap small muted" },
          statusBadge(run.status, t(`run.status.${run.status}`)),
          h("span", { class: "mono", text: fmtTime(run.createdAt, { seconds: true }) }),
          h("span", { text: t(`origin.${run.origin || "manual"}`) }),
          run.presetName ? h("span", { text: t("history.detail.preset", { name: presetName(run.presetName) }) }) : null,
          run.group ? h("span", { text: t("group.detail", { name: run.group.name || run.group.id, provider: run.target?.providerName || "—", key: runKeyLabel(run) || t("group.keyAuto") }) })
            : runKeyLabel(run) ? h("span", {}, t("history.detail.key"), h("span", { class: "mono", text: runKeyLabel(run) })) : null,
          run.finishedAt && run.createdAt ? h("span", { class: "mono", text: fmtDuration(toMs(run.finishedAt) - toMs(run.startedAt ?? run.createdAt)) }) : null)),
      h("div", { class: "row wrap" },
        h("a", { class: "btn btn-sm", href: `#/detect?provider=${encodeURIComponent(run.target?.providerId || "")}&model=${encodeURIComponent(run.target?.model || "")}` }, icon("play", 14), h("span", { text: t("history.detail.again") })),
        h("a", { class: "btn btn-sm", href: `#/history?provider=${encodeURIComponent(run.target?.providerId || "")}&model=${encodeURIComponent(run.target?.model || "")}&trend=1` }, icon("trend", 14), h("span", { text: t("history.trend") })),
        active ? button(t("detect.stop"), { sm: true, icon: "stop", onClick: async () => {
          const updated = await api.cancelRun(run.id);
          if (updated?.id) setRun(updated);
        } }) : null,
        button(t("common.delete"), { sm: true, icon: "trash", variant: "danger", disabled: active, onClick: async () => {
          const ok = await confirmDialog({ title: t("history.delete.title"), message: t("history.delete.message", { n: 1 }), confirm: t("common.delete"), danger: true });
          if (!ok) return;
          await api.deleteRuns([run.id]);
          state.runs.delete(run.id);
          toast(t("history.deleted", { n: 1 }), "ok");
          navigate("#/history");
        } }))));

    if (!built) {
      built = true;
      fill(body, result, roundSlot, h("div", { class: "cards" }, cards), requestSlot);
    }
    result.update(run);
    const rounds = run.rounds || [];
    roundAt = Math.min(roundAt, Math.max(0, rounds.length - 1));
    if (rounds.length !== roundCount) {
      roundCount = rounds.length;
      fill(roundSlot, rounds.length > 1 ? tabs({
        label: t("result.rounds"), value: roundAt,
        items: rounds.map((_, i) => ({ id: i, label: t("result.round.n", { n: i + 1 }) })),
        onChange: (next) => {
          roundAt = next;
          paint();
        },
      }) : null);
    }
    const round = rounds[roundAt];
    paintCards();
    paintRequest(round);
  }

  function paintRequest(round) {
    const samples = (round?.samples || []).filter(Boolean);
    const request = samples.find((s) => s.request)?.request || null;
    const names = [...new Set(samples.flatMap((s) => s.request?.headerNames || []))];
    const usageOf = (s) => (s.usage ? [s.usage.input, s.usage.output, s.usage.reasoning].map((n) => (typeof n === "number" ? n : "—")).join(" / ") : "—");
    fill(requestSlot, h("section", { class: "panel", "aria-label": t("history.request") },
      h("div", { class: "panel-head" }, h("h2", { class: "panel-title", text: t("history.request") })),
      h("div", { class: "panel-body" },
        h("dl", { class: "kv" },
          h("dt", { text: t("cfg.api") }), h("dd", { text: apiLabel(request?.api || run.api) }),
          h("dt", { text: t("cfg.client") }), h("dd", { text: `${clientLabel(request?.client || run.client)}${(request?.client || run.client) !== "standard" ? ` · ${request?.clientMode || run.config?.clientMode || ""}` : ""}${request?.clientNote ? `（${request.clientNote}）` : ""}` }),
          h("dt", { text: t("history.request.route") }), h("dd", { text: run.target?.route === "gateway" ? t("kind.gateway") : t("kind.key") }),
          h("dt", { text: t("col.cost") }), h("dd", { class: "mono", ...historyCost(run.cost) }),
          request?.url ? [h("dt", { text: "URL" }), h("dd", { class: "mono", text: request.url })] : null,
          h("dt", { text: t("history.request.headers") }), h("dd", { class: "mono", text: names.length ? names.join(", ") : "—" }),
          h("dt", { text: t("detect.config") }), h("dd", { text: configSummary(run.config) })),
        samples.length ? h("div", { class: "table-wrap", style: "background:none" }, h("table", { class: "tbl" },
          h("thead", {}, h("tr", {}, h("th", { text: t("history.request.sample") }), h("th", { text: t("col.status") }), h("th", { class: "num", text: "HTTP" }), h("th", { text: "finish" }), h("th", { text: t("sample.responseModel") }), h("th", { class: "num", text: t("history.request.usage") }), h("th", { text: "response id" }))),
          h("tbody", {}, (round?.samples || []).map((s, i) => {
            if (!s) return null;
            const st = sampleStatus(s);
            const retrying = st === "requesting" && s.retries > 0;
            const statusCell = retrying
              ? statusBadge(st, t("sample.status.retrying", { n: s.retries, max: s.maxRetries || 2 }))
              : s.retries > 0
                ? [statusBadge(st, t(`sample.status.${st}`)), h("span", { class: "small faint", text: ` · ${t("sample.retried", { n: s.retries })}` })]
                : statusBadge(st, t(`sample.status.${st}`));
            return h("tr", {},
              h("td", { class: "mono", text: `#${i + 1}` }),
              h("td", {}, statusCell),
              h("td", { class: "num", text: s.httpStatus ?? "—" }),
              h("td", { class: "mono", text: s.finishReason || "—" }),
              h("td", { class: "mono", text: s.responseModel || "—" }),
              h("td", { class: "num", text: usageOf(s) }),
              h("td", { class: "mono", text: s.responseId || "—", title: s.responseId || "" }));
          })))) : null)));
  }

  async function load() {
    fill(body, skeleton(6));
    built = false;
    roundCount = -1;
    try {
      const data = await api.getRun(id);
      run = data;
      if (isActive(run)) setRun(run);
      paint();
    } catch (error) {
      fill(head, null);
      fill(body, error.status === 404
        ? empty(t("history.notFound"), h("a", { class: "btn", href: "#/history", text: t("history.back") }))
        : errorState(t("history.detail.loadFailed"), error, load));
    }
  }

  offs.push(on("run", (item) => {
    if (item.id !== id) return;
    run = item;
    paint();
  }));
  load();
  return () => {
    for (const off of offs) off();
  };
}

/* ───────── 对比 ───────── */
function compareView(root, ids) {
  const body = h("div", { class: "stack gap-16" }, skeleton(6));
  add(root, h("div", {}, h("a", { class: "btn btn-ghost btn-sm", href: "#/history" }, icon("left", 14), h("span", { text: t("history.back") }))), body);

  async function load() {
    fill(body, skeleton(6));
    let runs;
    try {
      runs = await Promise.all(ids.slice(0, 2).map((id) => api.getRun(id)));
    } catch (error) {
      fill(body, errorState(t("history.compare.loadFailed"), error, load));
      return;
    }
    const [a, b] = runs;
    const na = poolNumbers(a);
    const nb = poolNumbers(b);
    const bins = 71;
    const ca = binCounts(na, bins);
    const cb = binCounts(nb, bins);
    const sa = na.length || 1;
    const sb = nb.length || 1;
    // 直方图重合度：两边各自归一后，逐箱取较小值求和（1 = 完全重合）。
    const overlap = ca.reduce((sum, v, i) => sum + Math.min(v / sa, cb[i] / sb), 0);
    const readout = h("div", { class: "field-readout", text: t("compare.hoverHint") });
    const canvas = lineField({
      mode: "compare", a: na, b: nb,
      onHover: (col) => {
        if (col < 0) {
          readout.textContent = t("compare.hoverHint");
          return;
        }
        const n = canvas.field.geo?.n || bins;
        const size = 355 / n;
        const from = Math.floor(col * size) + 1;
        const to = Math.min(355, Math.floor((col + 1) * size));
        const inA = na.filter((v) => v >= from && v <= to).length;
        const inB = nb.filter((v) => v >= from && v <= to).length;
        readout.textContent = `x ${from}–${to} · A ${((inA / sa) * 100).toFixed(1)}% (n ${inA}) · B ${((inB / sb) * 100).toFixed(1)}% (n ${inB})`;
      },
    }, { role: "img", "aria-label": t("compare.aria") });
    const label = (run, tag, cls) => h("span", {}, h("i", { class: cls }), h("b", { text: `${tag} ` }),
      h("a", { href: `#/history/${encodeURIComponent(run.id)}`, text: `${run.target?.providerName || ""} · ${run.target?.model || ""}` }),
      h("span", { class: "mono faint", text: `  ${fmtTime(run.createdAt)} · n ${run === a ? na.length : nb.length}` }));
    const side = (run, tag) => h("section", { class: "panel" },
      h("div", { class: "panel-head" }, h("h3", { class: "panel-title", text: `${tag} · ${run.target?.model || ""}` }), h("span", { class: "grow" }),
        run.verdict?.verdict ? verdictBadge(run.verdict.verdict, run.verdict.label) : null),
      h("div", { class: "panel-body" }, protocolNotice(run) || [
        h("div", { class: "serif", style: "font-size:24px;line-height:1.1", text: run.verdict?.top?.display_name || run.analysis?.prediction_name || t("result.noTop") }),
        rankingList(run.analysis, { verdict: run.verdict })]));
    fill(body,
      h("h2", { class: "section-title", text: t("compare.title") }),
      h("section", { class: "panel" },
        h("div", { class: "panel-body" },
          h("div", { class: "legend" }, label(a, "A", ""), label(b, "B", "b")),
          h("div", { class: "field-box compare-field" }, canvas, h("div", { class: "axis" }, h("span", { text: "1" }), h("span", { text: t("compare.axis") }), h("span", { text: "355" }))),
          readout,
          h("p", { class: "note" }, t("compare.overlap"), " ", h("b", { class: "mono", text: fmtPct(overlap) }), " · ", t("compare.overlap.note")))),
      h("div", { class: "compare-grid" }, side(a, "A"), side(b, "B")),
      h("p", { class: "disclaimer", text: t("result.disclaimer") }));
  }
  if (ids.length < 2) fill(body, empty(t("history.compare.need"), h("a", { class: "btn", href: "#/history", text: t("history.back") })));
  else load();
  return () => {};
}

export function mount(root, route) {
  if (route.path[1]) return detailView(root, route.path[1]);
  const compare = route.query.get("compare");
  if (compare) return compareView(root, compare.split(",").filter(Boolean));
  return listView(root, route);
}

