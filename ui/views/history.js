// 记录：列表（筛选、分页、批量删除）、详情、两次检测叠图对比、趋势。
import { add, h, icon, mount as fill } from "../dom.js";
import { t, presetName } from "../i18n.js";
import { api } from "../api.js";
import { requestPrompts } from "../actions.js";
import { state, on, setRun, isActive, providerById } from "../store.js";
import { lineField, ticks, binCounts } from "../linefield.js";
import {
  VERDICTS, SEVERITY, fmtTime, fmtDuration, fmtPct, fmtDate, relTime, poolNumbers, apiShort, clientLabel, apiLabel,
  configSummary, sampleStatus, isFailedSample, isLiveStatus, toMs, runKeyLabel, groupById, memberLabel, providerRef, providerRefText, protocolIssueOf,
} from "../format.js";
import {
  button, select, multiSelect, tabs, toast, confirmDialog, skeleton, empty, errorState, verdictBadge, statusBadge,
} from "../components/ui.js";
import { dateRange, rangeBounds, rangeIsAll } from "../components/daterange.js";
import { sampleCard } from "../components/sample.js";
import { resultPanel, rankingList, exportRuns, protocolNotice } from "../components/result.js";

const PAGE = 100;
const ui = { providerIds: [], models: [], groupIds: [], memberRefs: [], verdicts: [], origins: [], range: { kind: "all" }, trend: false, selected: new Set() };
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });

// 小额检测保留到百万分之一美元，缺少账本价格时用占位符并说明来源。
function historyCost(cost) {
  if (!Number.isFinite(cost?.usd)) return { text: "—", title: t("history.cost.unavailable") };
  const text = cost.usd > 0 && cost.usd < 0.000001 ? "<$0.000001" : usd.format(cost.usd);
  return {
    text: cost.partial ? t("history.cost.partial", { amount: text }) : text,
    title: t(cost.partial ? "history.cost.partialHint" : "history.cost.source"),
  };
}

const navigate = (hash) => {
  location.hash = hash;
};

/* ───────── 趋势 ───────── */
function trendPanel({ providerId = "", model = "", groupId = "", memberRef = "" }) {
  const group = groupId ? groupById(groupId) : null;
  const member = group?.members.find((item) => item.ref === memberRef) || null;
  const caption = groupId
    ? `${t("group.heading", { name: group?.name || groupId })} · ${member ? memberLabel(member) : memberRef}`
    : `${providerById(providerId)?.name || providerId} · ${model}`;
  const trendQuery = groupId ? { groupId, memberRef } : { providerId, model };
  const detectHref = groupId
    ? `#/detect?group=${encodeURIComponent(groupId)}&member=${encodeURIComponent(memberRef)}`
    : `#/detect?provider=${encodeURIComponent(providerId)}&model=${encodeURIComponent(model)}`;
  const body = h("div", { class: "panel-body" }, skeleton(3, [40, 20, 14]));
  const days = { value: 30 };
  const head = h("div", { class: "panel-head" },
    h("h2", { class: "panel-title", text: t("trend.title") }),
    h("span", { class: "mono small faint ellipsis", text: caption }),
    h("span", { class: "grow" }),
    select({ aria: t("trend.range"), value: "30", cls: "input-sm", options: [7, 30, 90].map((n) => ({ value: n, label: t("trend.days", { n }) })), onChange: (v) => {
      days.value = Number(v);
      load();
    } }));
  head.querySelector("select").style.width = "auto";
  const el = h("section", { class: "panel", "aria-label": t("trend.title") }, head, body);

  async function load() {
    fill(body, skeleton(3, [40, 20, 14]));
    let data;
    try {
      data = await api.trends({ ...trendQuery, days: days.value });
    } catch (error) {
      fill(body, errorState(t("trend.loadFailed"), error, load));
      return;
    }
    const points = data?.points || [];
    const hours = data?.hours || [];
    const summary = data?.summary || { total: points.length, bad: 0, badRate: 0 };
    if (!points.length) {
      fill(body, empty(t("trend.empty"), h("a", { class: "btn", href: detectHref, text: t("board.detect") })));
      return;
    }
    const readout = h("div", { class: "field-readout", text: t("trend.hoverHint") });
    const timeline = lineField({
      mode: "timeline",
      points: points.map((p) => ({ p: p.probability, ink: `--verdict-${VERDICTS.includes(p.verdict) ? p.verdict : "unlisted"}`, level: SEVERITY[p.verdict] || 1 })),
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
    const hourReadout = h("div", { class: "field-readout", text: t("trend.hours.hint") });
    const heat = lineField({
      mode: "hours", hours,
      onHover: (col) => {
        const item = hours[col];
        hourReadout.textContent = col >= 0 && item ? t("trend.hours.readout", { h: String(col).padStart(2, "0"), total: item.total || 0, bad: item.bad || 0 }) : t("trend.hours.hint");
      },
    }, { role: "img", "aria-label": t("trend.hours") });
    const rate = summary.total ? summary.bad / summary.total : 0;
    fill(body,
      h("p", { class: summary.bad ? "verdict" : "muted", dataset: summary.bad ? { v: "mismatch" } : {}, style: "font-size:13px;white-space:normal" },
        summary.bad ? icon("warn", 14) : null,
        h("span", { text: t("trend.summary", { n: summary.total, k: summary.bad, pct: (rate * 100).toFixed(rate && rate < 0.1 ? 1 : 0) }) + (summary.lastBadAt ? ` · ${t("trend.lastBad", { when: relTime(summary.lastBadAt) })}` : "") })),
      h("div", { class: "trend-grid" },
        h("div", { class: "stack" }, h("span", { class: "label", text: t("trend.timeline") }),
          h("div", { class: "field-box" }, timeline, h("div", { class: "axis" }, h("span", { text: fmtDate(points[0].t) }), h("span", { text: "0.75 ▸" }), h("span", { text: fmtDate(points[points.length - 1].t) }))),
          readout),
        h("div", { class: "stack" }, h("span", { class: "label", text: t("trend.hours") }),
          h("div", { class: "field-box" }, heat, h("div", { class: "axis" }, h("span", { text: "00" }), h("span", { text: "06" }), h("span", { text: "12" }), h("span", { text: "18" }), h("span", { text: "23" }))),
          hourReadout)),
      h("div", { class: "legend" }, VERDICTS.map((v) => h("span", { class: "verdict", dataset: { v } }, icon(`v-${v}`, 12), h("span", { text: t(`verdict.${v}`) }))),
        h("span", { class: "faint", text: t("trend.legend") })));
  }
  load();
  return el;
}

/* ───────── 列表 ───────── */
function listView(root, route) {
  if (route.query.get("group")) {
    // 从看板的路由组成员格子跳过来：筛到这个组、这个成员。
    const group = route.query.get("group");
    const member = route.query.get("member") || "";
    Object.assign(ui, { groupIds: [group], memberRefs: member ? [member] : [], providerIds: [], models: [], trend: route.query.get("trend") === "1" });
    history.replaceState(null, "", "#/history");
  } else if (route.query.get("provider")) {
    const provider = route.query.get("provider");
    const model = route.query.get("model") || "";
    Object.assign(ui, { providerIds: [provider], models: model ? [model] : [], groupIds: [], memberRefs: [], trend: route.query.get("trend") === "1" });
    history.replaceState(null, "", "#/history");
  }
  let rows = [];
  let total = 0;
  let loading = true;
  let more = false;
  let error = null;
  let aborter = null;
  let timer = 0;
  const offs = [];

  const rangeSlot = h("div", { class: "range-row" });
  const filters = h("div", { class: "filters" });
  const trendSlot = h("div", {});
  const tableSlot = h("div", {});
  const pager = h("div", { class: "pager" });
  add(root, rangeSlot, filters, trendSlot, tableSlot, pager);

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
    load(true);
  } });
  const exportBtn = button(t("result.export"), { sm: true, icon: "download", onClick: () => exportRuns([...ui.selected]) });
  // 不可用的按钮收不到鼠标事件，所以悬停提示挂在外面包一层上（.tip-wrap[data-tip]，样式里画）。
  // 提示位置：趋势贴着按钮左边展开；对比以按钮为中心，只在会越出窗口时才改成贴边。
  const tipWrap = (btn, align) => h("span", { class: "tip-wrap", dataset: { side: align === "center" ? "center" : "right" }, onMouseenter: align === "center" ? (event) => {
    const el = event.currentTarget;
    const rect = el.getBoundingClientRect();
    const half = (el.dataset.tip || "").length * 6.5 + 12; // 12px 字号的大致半宽
    const mid = rect.left + rect.width / 2;
    el.dataset.side = mid - half < 8 ? "right" : mid + half > window.innerWidth - 8 ? "left" : "center";
  } : null }, btn);
  const trendBtn = button(t("history.trend"), { sm: true, icon: "trend", onClick: () => {
    ui.trend = !ui.trend;
    paintTrend();
  } });
  const trendTip = tipWrap(trendBtn, "start");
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
    // 在 magpie 里停用的供应商还有旧记录：也列在筛选里，名字后面注明。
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
      paintTrend();
      await load(true);
    } catch (err) {
      if (err.status !== 409) throw err;
      toast(t("history.cleanup.changed"), "error");
    }
  }

  function paintRange() {
    fill(rangeSlot, dateRange({ value: ui.range, onChange: (next) => {
      ui.range = next;
      changed();
    } }), h("span", { class: "grow" }),
    button(t("history.cleanup"), { sm: true, icon: "trash", variant: "ghost", onClick: cleanupOrphanedRuns }));
  }

  function syncFilterVisibility() {
    const showGroup = state.groups.length > 0 || ui.groupIds.length > 0;
    groupCtrl.hidden = !showGroup;
    if (!showGroup) groupCtrl.close();
    const showMember = selectedGroups().length > 0;
    memberCtrl.hidden = !showMember;
    if (!showMember) memberCtrl.close();
  }

  function syncFilters() {
    syncFilterVisibility();
    for (const ctrl of filterCtrls) ctrl.sync();
  }

  fill(filters,
    providerCtrl,
    modelCtrl,
    // 路由组筛选：有路由组时才出现；选了组以后可以再筛到成员（趋势按单个成员看）。
    groupCtrl,
    memberCtrl,
    verdictCtrl,
    originCtrl,
    h("span", { class: "grow" }), h("span", { class: "toolbar-actions" }, trendTip, compareTip, exportBtn, deleteBtn));
  paintRange();
  syncFilters();

  function changed() {
    ui.selected.clear();
    paintTrend();
    load(true);
  }

  function paintTrend() {
    // 趋势按“一个供应商的一个模型”或“一个路由组的一个成员”看。
    const singleGroup = ui.groupIds.length === 1 ? ui.groupIds[0] : "";
    const singleMember = ui.memberRefs.length === 1 ? ui.memberRefs[0] : "";
    const singleProvider = ui.providerIds.length === 1 ? ui.providerIds[0] : "";
    const singleModel = ui.models.length === 1 ? ui.models[0] : "";
    const byMember = Boolean(singleGroup && singleMember);
    const can = byMember || Boolean(singleProvider && singleModel);
    trendBtn.disabled = !can;
    trendTip.dataset.tip = can ? "" : t("history.trend.hint");
    trendBtn.setAttribute("aria-pressed", ui.trend && can ? "true" : "false");
    fill(trendSlot, ui.trend && can ? trendPanel(byMember ? { groupId: singleGroup, memberRef: singleMember } : { providerId: singleProvider, model: singleModel }) : null);
  }

  function paintSelection() {
    const n = ui.selected.size;
    // 停止、失败的记录没有排名，对比时那一侧只会是空的，所以不让选。
    const empty = [...ui.selected].some((id) => {
      const row = rows.find((item) => item.id === id);
      return row && !row.top;
    });
    compareBtn.disabled = n !== 2 || empty;
    compareTip.dataset.tip = empty ? t("history.compare.noResult") : n === 2 ? "" : t("history.compare.need");
    deleteBtn.disabled = n === 0;
    exportBtn.disabled = n === 0;
    deleteBtn.querySelector("span").textContent = n ? `${t("common.delete")} (${n})` : t("common.delete");
  }

  // 分页同时传时间和 id，保留页尾同一毫秒的其他检测记录。
  const query = (lastRow) => {
    const out = {
      providerId: ui.providerIds,
      model: ui.models,
      groupId: ui.groupIds,
      memberRef: ui.memberRefs,
      verdict: ui.verdicts,
      origin: ui.origins,
      limit: PAGE,
    };
    if (lastRow) {
      out.before = toMs(lastRow.createdAt);
      out.beforeId = lastRow.id;
    }
    const { from, to } = rangeBounds(ui.range);
    if (from) out.from = from;
    if (to) out.to = to;
    return out;
  };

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
      const filtered = ui.providerIds.length || ui.models.length || ui.groupIds.length || ui.memberRefs.length || ui.verdicts.length || ui.origins.length || !rangeIsAll(ui.range);
      fill(tableSlot, empty(filtered ? t("history.noMatch") : t("history.empty"),
        filtered ? button(t("filter.clear"), { onClick: () => {
          Object.assign(ui, { providerIds: [], models: [], groupIds: [], memberRefs: [], verdicts: [], origins: [], range: { kind: "all" } });
          paintRange();
          for (const ctrl of filterCtrls) ctrl.set([]);
          syncFilterVisibility();
          changed();
        } }) : h("a", { class: "btn btn-primary", href: "#/detect", text: t("history.goDetect") }), "history"));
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
    const body = h("tbody", {}, rows.map((row) => rowEl(row, allBox)));
    fill(tableSlot, h("div", { class: "table-wrap" }, h("table", { class: "tbl tbl-runs" },
      h("thead", {}, h("tr", {},
        h("th", { class: "tight" }, h("span", { class: "check-hit" }, allBox)),
        h("th", { text: t("col.time") }), h("th", { text: t("col.provider") }), h("th", { text: t("col.model") }),
        h("th", { text: t("col.apiClient") }), h("th", { text: t("col.verdict") }), h("th", { text: t("col.top") }),
        h("th", { text: t("col.confidence") }), h("th", { class: "num", text: t("col.validSamples") }), h("th", { class: "num", text: t("col.duration") }),
        h("th", { class: "num", text: t("col.cost"), title: t("history.cost.source") }), h("th", { text: t("col.origin") }))),
      body)));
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
      if (at < 0) return;
      rows.splice(at, 1);
      ui.selected.delete(row.id);
      total = Math.max(0, total - 1);
    } else if (at >= 0) rows[at] = row;
    else {
      // 新记录：符合当前筛选就放到最前面。
      if (ui.providerIds.length && !ui.providerIds.includes(row.providerId)) return;
      if (ui.models.length && !ui.models.includes(row.model)) return;
      if (ui.groupIds.length && !ui.groupIds.includes(row.groupId)) return;
      if (ui.memberRefs.length && !ui.memberRefs.includes(row.memberRef)) return;
      if (ui.verdicts.length && !ui.verdicts.includes(row.verdict)) return;
      if (ui.origins.length && !ui.origins.includes(row.origin)) return;
      const { from, to } = rangeBounds(ui.range);
      if ((from && toMs(row.createdAt) < from) || (to && toMs(row.createdAt) >= to)) return;
      rows.unshift(row);
      total += 1;
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!loading && !error) {
        paintTable();
        paintPager();
      }
    }, 300);
  }));
  offs.push(on("providers", syncFilters));

  paintTrend();
  paintTable();
  load(true);

  return () => {
    aborter?.abort();
    clearTimeout(timer);
    for (const ctrl of filterCtrls) ctrl.close();
    for (const off of offs) off();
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

