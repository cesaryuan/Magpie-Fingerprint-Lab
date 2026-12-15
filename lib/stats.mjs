// 看板和趋势的统计：全是 RunRow 数组上的纯函数。
// 判定只算跑完的检测（status = 'done'）；“坏” = 判定为 mismatch 或 family。

export const VERDICTS = ["match", "weak", "family", "mismatch", "unlisted", "failed"];
export const RECENT = 12;

const BAD = new Set(["mismatch", "family"]);
const ABNORMAL = new Set(["weak", "family", "mismatch", "failed"]);
export const isBad = (verdict) => BAD.has(verdict);
export const isAbnormal = (verdict) => ABNORMAL.has(verdict);

const toMs = (value) => (typeof value === "number" ? value : Date.parse(value) || 0);
const finished = (row) => row && row.status === "done" && VERDICTS.includes(row.verdict);
const byTime = (a, b) => toMs(a.createdAt) - toMs(b.createdAt);
const emptyCounts = () => Object.fromEntries(VERDICTS.map((verdict) => [verdict, 0]));

/** 按检测记录汇总，避免同一模型在多个路由组出现时重复计费。 */
function providerStats(rows, names) {
  const totals = new Map();
  for (const row of rows) {
    if (!names.has(row.providerId) || row.status === "queued") continue;
    const stats = totals.get(row.providerId) ?? { total: 0, bad: 0, cost: { usd: null, partial: false } };
    if (finished(row)) {
      stats.total++;
      if (isBad(row.verdict)) stats.bad++;
    }
    // 取消或中断的检测也可能已经产生费用，缺价不能当作免费。
    if (Number.isFinite(row.cost?.usd)) stats.cost.usd = (stats.cost.usd ?? 0) + row.cost.usd;
    if (!Number.isFinite(row.cost?.usd) || row.cost.partial) stats.cost.partial = true;
    totals.set(row.providerId, stats);
  }
  return Object.fromEntries(totals);
}

// 供应商 × 模型的格子。供应商列表里的每个模型都有一格（没测过的 last 为 null）；
// 现有供应商测过的旧模型排在后面。recent 从旧到新，最多 12 个。
// options.hiddenIds：在 magpie 里停用的供应商，不占格子（它们的记录还在，只是看板上不列）。
// options.groups：路由分组 → 结果里多一个 groups（见 boardGroups）。
export function board(rows, providers = [], now = Date.now(), { hiddenIds, groups, from, to } = {}) {
  // 与检测记录页一致，按创建时间筛选，含起点、不含终点。
  const period = rows.filter((row) => (!from || toMs(row.createdAt) >= from) && (!to || toMs(row.createdAt) < to));
  const names = new Map();
  const cells = new Map();
  const key = (providerId, model) => `${providerId}\u0000${model}`;
  for (const provider of providers) {
    if (provider.off) continue;
    names.set(provider.id, provider.name);
    for (const model of provider.models || []) {
      cells.set(key(provider.id, model.id), { providerId: provider.id, providerName: provider.name, model: model.id, last: null, counts: emptyCounts(), recent: [] });
    }
  }
  for (const row of period.filter(finished).sort(byTime)) {
    // 历史记录不能把已删除的供应商重新加回看板。
    if (!names.has(row.providerId)) continue;
    const id = key(row.providerId, row.model);
    let cell = cells.get(id);
    if (!cell) {
      cell = { providerId: row.providerId, providerName: names.get(row.providerId) || row.providerName || row.providerId, model: row.model, last: null, counts: emptyCounts(), recent: [] };
      cells.set(id, cell);
    }
    cell.last = row;
    cell.counts[row.verdict]++;
    cell.recent.push(row.verdict);
    if (cell.recent.length > RECENT) cell.recent.shift();
  }
  const out = { cells: [...cells.values()], providerStats: providerStats(period, names), updatedAt: now };
  if (groups) {
    // 路由配置可能仍点名已删除的供应商。统计前排除失效引用，保留停用成员的提示。
    const known = new Set([...names.keys(), ...(hiddenIds || [])]);
    const visible = groups.map((group) => ({
      ...group,
      members: group.members.filter((member) => known.has(member.providerId)),
    })).filter((group) => group.members.length);
    out.groups = boardGroups(period, visible);
  }
  return out;
}

// 一个分组成员的记录 = 同一个供应商 + 同一个模型的已完成检测；成员点名了密钥的，还得是同一把密钥
// （用别的密钥、或没记下密钥的检测不算）；没点名密钥的成员，这个供应商 + 模型的任何检测都算。
export const memberMatcher = (member) => (row) => row.providerId === member.providerId && row.model === member.model && (!member.keyId || row.keyId === member.keyId);

// 路由分组的看板：每个成员最近一次的结论、各结论的次数、最近 12 次；summary 按成员“最近一次”的结论汇总。
export function boardGroups(rows, groups = []) {
  const done = rows.filter(finished).sort(byTime);
  return groups.map((group) => {
    const summary = { members: group.members.length, checked: 0, ...emptyCounts(), unchecked: 0 };
    const members = group.members.map((member) => {
      const mine = done.filter(memberMatcher(member));
      const counts = emptyCounts();
      for (const row of mine) counts[row.verdict]++;
      const last = mine.at(-1) ?? null;
      if (last) {
        summary.checked++;
        summary[last.verdict]++;
      } else summary.unchecked++;
      return { ...member, last, counts, recent: mine.slice(-RECENT).map((row) => row.verdict) };
    });
    return { id: group.id, name: group.name, routing: group.routing ?? null, off: Boolean(group.off), model: group.model, members, summary };
  });
}

// 一个供应商（可再限定模型）在最近 days 天里的走势。points 从旧到新；hours 按本地小时分 24 桶。
// match：自定的筛选（按分组成员看趋势时用），给了就不看 providerId / model。
export function trends(rows, { providerId, model, days = 30, now = Date.now(), match } = {}) {
  const span = Math.min(3650, Math.max(1, Number(days) || 30));
  const since = now - span * 86400000;
  const mine = rows
    .filter(finished)
    .filter((row) => (match ? match(row) : (!providerId || row.providerId === providerId) && (!model || row.model === model)) && toMs(row.createdAt) >= since)
    .sort(byTime);
  const hours = Array.from({ length: 24 }, () => ({ total: 0, bad: 0 }));
  let bad = 0;
  let lastBadAt = null;
  const points = mine.map((row) => {
    const t = toMs(row.createdAt);
    const bucket = hours[new Date(t).getHours()];
    bucket.total++;
    if (isBad(row.verdict)) {
      bucket.bad++;
      bad++;
      lastBadAt = t;
    }
    return { t, verdict: row.verdict, probability: row.probability ?? null, top: row.top ?? null, topName: row.topName ?? "", runId: row.id, elapsedMs: row.elapsedMs ?? null };
  });
  const total = points.length;
  return { points, hours, summary: { total, bad, badRate: total ? bad / total : 0, lastBadAt } };
}

function toSet(value) {
  if (!value) return null;
  if (value instanceof Set) return value.size ? value : null;
  if (Array.isArray(value)) {
    const items = value.map((item) => String(item ?? "").trim()).filter(Boolean);
    return items.length ? new Set(items) : null;
  }
  const text = String(value).trim();
  return text ? new Set([text]) : null;
}

// 列表筛选：/api/runs 用。按创建时间从新到旧。各筛选字段支持单值或多值数组。
export function filterRows(rows, { providerId, model, verdict, origin, groupId, memberRef, before, beforeId, from, to, limit = 100 } = {}) {
  const providers = toSet(providerId);
  const models = toSet(model);
  const verdicts = toSet(verdict);
  const origins = toSet(origin);
  const groups = toSet(groupId);
  const members = toSet(memberRef);
  const matched = rows.filter((row) => (
    (!providers || providers.has(row.providerId))
    && (!models || models.has(row.model))
    && (!verdicts || verdicts.has(row.verdict))
    && (!origins || origins.has(row.origin))
    && (!groups || groups.has(row.groupId))
    && (!members || members.has(row.memberRef))
    && (!(Number(from) > 0) || toMs(row.createdAt) >= Number(from))
    && (!(Number(to) > 0) || toMs(row.createdAt) < Number(to))
  ));
  const total = matched.length;
  const cut = Number(before);
  // 批量检测可能在同一毫秒创建。用 id 升序打破平局，旧客户端只传 before 时仍按时间排除。
  const page = matched
    .filter((row) => !Number.isFinite(cut) || cut <= 0 || toMs(row.createdAt) < cut
      || (toMs(row.createdAt) === cut && beforeId && row.id > beforeId))
    .sort((a, b) => byTime(b, a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, Math.min(1000, Math.max(1, Number(limit) || 100)));
  return { rows: page, total };
}

const HOUR_MS = 3600_000;
const DAY_MS = 86400_000;
const TIMELINE_MAX = 240;

const pad2 = (n) => String(n).padStart(2, "0");
const isoDateLocal = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

function floorBucket(ms, granularity) {
  const d = new Date(ms);
  if (granularity === "hour") {
    d.setMinutes(0, 0, 0);
  } else if (granularity === "3h") {
    d.setHours(Math.floor(d.getHours() / 3) * 3, 0, 0, 0);
  } else if (granularity === "12h") {
    d.setHours(d.getHours() < 12 ? 0 : 12, 0, 0, 0);
  } else if (granularity === "day") {
    d.setHours(0, 0, 0, 0);
  } else if (granularity === "week") {
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    d.setHours(0, 0, 0, 0);
  } else {
    d.setDate(1);
    d.setHours(0, 0, 0, 0);
  }
  return d.getTime();
}

function nextBucket(ms, granularity) {
  const d = new Date(ms);
  if (granularity === "hour") d.setHours(d.getHours() + 1);
  else if (granularity === "3h") d.setHours(d.getHours() + 3);
  else if (granularity === "12h") d.setHours(d.getHours() + 12);
  else if (granularity === "day") d.setDate(d.getDate() + 1);
  else if (granularity === "week") d.setDate(d.getDate() + 7);
  else d.setMonth(d.getMonth() + 1);
  const next = d.getTime();
  return next > ms ? next : ms + HOUR_MS;
}

function pickGranularity(spanMs) {
  if (spanMs <= 36 * HOUR_MS) return "hour";
  if (spanMs <= 4 * DAY_MS) return "3h";
  if (spanMs <= 14 * DAY_MS) return "12h";
  if (spanMs <= 62 * DAY_MS) return "day";
  if (spanMs <= 240 * DAY_MS) return "week";
  return "month";
}

function makeCostAgg() {
  return { usd: null, partial: false, pricedCount: 0 };
}

function addRowCost(agg, row) {
  if (row.status === "queued") return;
  if (Number.isFinite(row.cost?.usd)) {
    agg.usd = (agg.usd ?? 0) + row.cost.usd;
    agg.pricedCount += 1;
  }
  if (!Number.isFinite(row.cost?.usd) || row.cost.partial) agg.partial = true;
}

function finishCost(agg) {
  return {
    usd: agg.usd,
    partial: agg.partial,
    avgUsd: agg.pricedCount > 0 && agg.usd !== null ? agg.usd / agg.pricedCount : null,
    pricedCount: agg.pricedCount,
  };
}

function createGroupAgg(meta) {
  return {
    ...meta,
    total: 0,
    finished: 0,
    counts: emptyCounts(),
    bad: 0,
    abnormal: 0,
    probSum: 0,
    probCount: 0,
    elapsedSum: 0,
    elapsedCount: 0,
    cost: makeCostAgg(),
    last: null,
    recent: [],
    topCounts: new Map(),
  };
}

function addToGroupAgg(agg, row) {
  agg.total += 1;
  addRowCost(agg.cost, row);
  if (!finished(row)) return;
  agg.finished += 1;
  agg.counts[row.verdict] += 1;
  if (isBad(row.verdict)) agg.bad += 1;
  if (isAbnormal(row.verdict)) agg.abnormal += 1;
  if (Number.isFinite(row.probability)) {
    agg.probSum += row.probability;
    agg.probCount += 1;
  }
  if (Number.isFinite(row.elapsedMs)) {
    agg.elapsedSum += row.elapsedMs;
    agg.elapsedCount += 1;
  }
  agg.last = {
    id: row.id,
    createdAt: row.createdAt,
    verdict: row.verdict,
    probability: row.probability ?? null,
    top: row.top ?? null,
    topName: row.topName ?? "",
  };
  agg.recent.push(row.verdict);
  if (agg.recent.length > RECENT) agg.recent.shift();
  if (row.top) {
    const entry = agg.topCounts.get(row.top) ?? { id: row.top, name: row.topName || row.top, count: 0 };
    entry.count += 1;
    if (row.topName) entry.name = row.topName;
    agg.topCounts.set(row.top, entry);
  }
}

function finalizeGroupAgg(agg, extra = {}) {
  let topModel = null;
  for (const entry of agg.topCounts.values()) {
    if (!topModel || entry.count > topModel.count) topModel = entry;
  }
  const { probSum, probCount, elapsedSum, elapsedCount, topCounts, cost, ...rest } = agg;
  return {
    ...rest,
    ...extra,
    badRate: agg.finished ? agg.bad / agg.finished : 0,
    matchRate: agg.finished ? agg.counts.match / agg.finished : 0,
    avgProbability: probCount ? probSum / probCount : null,
    avgElapsedMs: elapsedCount ? elapsedSum / elapsedCount : null,
    cost: finishCost(cost),
    topModel,
  };
}

/**
 * 记录页服务端全量统计：/api/runs/stats 用。
 * - tabs 基于不含 verdict 的当前筛选汇总，便于表格上方“全部 / 异常 / 一致”快捷切换始终展示完整计数。
 * - heatmap 固定覆盖近 heatmapWeeks 周（默认 52 周），不受 from/to 限制，但遵循供应商/模型/分组/判定/来源筛选。
 */
export function historyStats(rows, {
  providerId, model, verdict, origin, groupId, memberRef, from, to,
  now = Date.now(), heatmapWeeks = 52,
} = {}) {
  const providers = toSet(providerId);
  const models = toSet(model);
  const verdicts = toSet(verdict);
  const origins = toSet(origin);
  const groups = toSet(groupId);
  const members = toSet(memberRef);
  const fromMs = Number(from) > 0 ? Number(from) : 0;
  const toMsBound = Number(to) > 0 ? Number(to) : 0;

  const matchesBase = (row) => (
    (!providers || providers.has(row.providerId))
    && (!models || models.has(row.model))
    && (!origins || origins.has(row.origin))
    && (!groups || groups.has(row.groupId))
    && (!members || members.has(row.memberRef))
  );
  const matchesRange = (row) => (
    (!fromMs || toMs(row.createdAt) >= fromMs)
    && (!toMsBound || toMs(row.createdAt) < toMsBound)
  );
  const matchesVerdict = (row) => !verdicts || verdicts.has(row.verdict);

  const tabs = { total: 0, abnormal: 0, match: 0 };
  const scoped = [];
  const heatmapSource = [];

  for (const row of rows) {
    if (!matchesBase(row)) continue;
    const inRange = matchesRange(row);
    if (inRange) {
      tabs.total += 1;
      if (row.verdict === "match") tabs.match += 1;
      else if (isAbnormal(row.verdict)) tabs.abnormal += 1;
    }
    if (!matchesVerdict(row)) continue;
    heatmapSource.push(row);
    if (inRange) scoped.push(row);
  }

  // 按时间从旧到新排一次，保证 recent、last、timeline 都按时间顺序。
  scoped.sort(byTime);

  // ── 1. 总览 KPI、24 小时分布、各维度拆分 ──
  const counts = emptyCounts();
  const originCounts = { manual: 0, schedule: 0, checkup: 0 };
  const hours = Array.from({ length: 24 }, () => ({ total: 0, bad: 0, abnormal: 0 }));
  const costAgg = makeCostAgg();
  const providerSet = new Set();
  const targetSet = new Set();
  const badTargetSet = new Set();

  let finishedCount = 0;
  let badCount = 0;
  let abnormalCount = 0;
  let validSamples = 0;
  let expectedSamples = 0;
  let probSum = 0;
  let probCount = 0;
  let elapsedSum = 0;
  let elapsedCount = 0;
  let lastBadAt = null;

  const targetMap = new Map();
  const providerMap = new Map();
  const providerModels = new Map();
  const providerBadModels = new Map();
  const modelMap = new Map();
  const modelProviders = new Map();
  const groupMap = new Map();
  const originMap = new Map();

  for (const row of scoped) {
    const t = toMs(row.createdAt);
    const originKey = row.origin || "manual";
    if (originKey in originCounts) originCounts[originKey] += 1;
    if (row.status !== "queued") {
      validSamples += Number(row.validSamples) || 0;
      expectedSamples += (Number(row.rounds) || 1) * 3;
    }
    addRowCost(costAgg, row);

    const pid = row.providerId || "";
    const pname = row.providerName || pid || "—";
    const m = row.model || "";
    const tKey = `${pid}\u0000${m}`;
    if (pid) providerSet.add(pid);
    if (pid || m) targetSet.add(tKey);

    let tAgg = targetMap.get(tKey);
    if (!tAgg) {
      tAgg = createGroupAgg({ key: tKey, providerId: pid, providerName: pname, model: m });
      targetMap.set(tKey, tAgg);
    }
    if (row.providerName) tAgg.providerName = row.providerName;
    addToGroupAgg(tAgg, row);

    if (pid) {
      let pAgg = providerMap.get(pid);
      if (!pAgg) {
        pAgg = createGroupAgg({ key: pid, providerId: pid, providerName: pname });
        providerMap.set(pid, pAgg);
        providerModels.set(pid, new Set());
        providerBadModels.set(pid, new Set());
      }
      if (row.providerName) pAgg.providerName = row.providerName;
      if (m) providerModels.get(pid).add(m);
      addToGroupAgg(pAgg, row);
    }

    if (m) {
      let mAgg = modelMap.get(m);
      if (!mAgg) {
        mAgg = createGroupAgg({ key: m, model: m });
        modelMap.set(m, mAgg);
        modelProviders.set(m, new Set());
      }
      if (pid) modelProviders.get(m).add(pid);
      addToGroupAgg(mAgg, row);
    }

    if (row.groupId) {
      let gAgg = groupMap.get(row.groupId);
      if (!gAgg) {
        gAgg = createGroupAgg({ key: row.groupId, groupId: row.groupId, groupName: row.groupName || row.groupId });
        groupMap.set(row.groupId, gAgg);
      }
      if (row.groupName) gAgg.groupName = row.groupName;
      addToGroupAgg(gAgg, row);
    }

    let oAgg = originMap.get(originKey);
    if (!oAgg) {
      oAgg = createGroupAgg({ key: originKey, origin: originKey });
      originMap.set(originKey, oAgg);
    }
    addToGroupAgg(oAgg, row);

    if (finished(row)) {
      finishedCount += 1;
      counts[row.verdict] += 1;
      const hBucket = hours[new Date(t).getHours()];
      hBucket.total += 1;
      if (isBad(row.verdict)) {
        badCount += 1;
        hBucket.bad += 1;
        lastBadAt = t;
        badTargetSet.add(tKey);
        if (pid && m) providerBadModels.get(pid)?.add(m);
      }
      if (isAbnormal(row.verdict)) {
        abnormalCount += 1;
        hBucket.abnormal += 1;
      }
      if (Number.isFinite(row.probability)) {
        probSum += row.probability;
        probCount += 1;
      }
      if (Number.isFinite(row.elapsedMs)) {
        elapsedSum += row.elapsedMs;
        elapsedCount += 1;
      }
    }
  }

  const byRisk = (a, b) => (b.badRate - a.badRate) || (b.bad - a.bad) || (b.abnormal - a.abnormal) || (b.total - a.total);
  const targets = [...targetMap.values()].map((agg) => finalizeGroupAgg(agg)).sort(byRisk);
  const providerList = [...providerMap.values()].map((agg) => finalizeGroupAgg(agg, {
    modelsCount: providerModels.get(agg.providerId)?.size || 0,
    badModelsCount: providerBadModels.get(agg.providerId)?.size || 0,
  })).sort(byRisk);
  const modelList = [...modelMap.values()].map((agg) => finalizeGroupAgg(agg, {
    providersCount: modelProviders.get(agg.model)?.size || 0,
  })).sort(byRisk);
  const groupList = [...groupMap.values()].map((agg) => finalizeGroupAgg(agg)).sort(byRisk);
  const originList = [...originMap.values()].map((agg) => finalizeGroupAgg(agg)).sort((a, b) => b.total - a.total);

  // ── 2. 时间序列分桶 ──
  const minT = scoped.length ? toMs(scoped[0].createdAt) : 0;
  const maxT = scoped.length ? toMs(scoped[scoped.length - 1].createdAt) : 0;
  const spanStart = fromMs || (scoped.length ? minT : now - 7 * DAY_MS);
  const rawEnd = toMsBound || Math.max(now, scoped.length ? maxT + 1 : now);
  const spanEnd = rawEnd > spanStart ? rawEnd : spanStart + HOUR_MS;
  const granularity = pickGranularity(spanEnd - spanStart);

  const buckets = [];
  const bucketMap = new Map();
  let cursor = floorBucket(spanStart, granularity);
  const limitBuckets = 240;
  while (cursor < spanEnd && buckets.length < limitBuckets) {
    const end = nextBucket(cursor, granularity);
    const bucket = {
      start: cursor,
      end,
      total: 0,
      finished: 0,
      counts: emptyCounts(),
      bad: 0,
      abnormal: 0,
      cost: makeCostAgg(),
      elapsedSum: 0,
      elapsedCount: 0,
      probSum: 0,
      probCount: 0,
    };
    buckets.push(bucket);
    bucketMap.set(cursor, bucket);
    cursor = end;
  }
  for (const row of scoped) {
    const t = toMs(row.createdAt);
    const key = floorBucket(t, granularity);
    const bucket = bucketMap.get(key);
    if (!bucket) continue;
    bucket.total += 1;
    addRowCost(bucket.cost, row);
    if (finished(row)) {
      bucket.finished += 1;
      bucket.counts[row.verdict] += 1;
      if (isBad(row.verdict)) bucket.bad += 1;
      if (isAbnormal(row.verdict)) bucket.abnormal += 1;
      if (Number.isFinite(row.elapsedMs)) {
        bucket.elapsedSum += row.elapsedMs;
        bucket.elapsedCount += 1;
      }
      if (Number.isFinite(row.probability)) {
        bucket.probSum += row.probability;
        bucket.probCount += 1;
      }
    }
  }
  const seriesBuckets = buckets.map((b) => ({
    start: b.start,
    end: b.end,
    total: b.total,
    finished: b.finished,
    counts: b.counts,
    bad: b.bad,
    abnormal: b.abnormal,
    badRate: b.finished ? b.bad / b.finished : 0,
    costUsd: b.cost.usd,
    costPartial: b.cost.partial,
    avgElapsedMs: b.elapsedCount ? b.elapsedSum / b.elapsedCount : null,
    avgProbability: b.probCount ? b.probSum / b.probCount : null,
  }));

  // ── 3. 单目标置信度时间线（筛选到单一目标时直接附带，无需额外请求） ──
  const singleMember = Boolean(groups && groups.size === 1 && members && members.size === 1);
  const timeline = (targets.length === 1 || singleMember)
    ? scoped.filter(finished).slice(-TIMELINE_MAX).map((row) => ({
      t: toMs(row.createdAt),
      verdict: row.verdict,
      probability: row.probability ?? null,
      top: row.top ?? null,
      topName: row.topName ?? "",
      runId: row.id,
      elapsedMs: row.elapsedMs ?? null,
    }))
    : [];

  // ── 4. 紧凑每日热力图（近 heatmapWeeks 周，周一列起、截至今天） ──
  const weeks = Math.min(53, Math.max(4, Number(heatmapWeeks) || 52));
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const mondayThisWeek = new Date(todayStart);
  mondayThisWeek.setDate(mondayThisWeek.getDate() - ((mondayThisWeek.getDay() + 6) % 7));
  const heatStart = new Date(mondayThisWeek);
  heatStart.setDate(heatStart.getDate() - (weeks - 1) * 7);
  const heatStartMs = heatStart.getTime();
  const heatEndMs = todayStart.getTime() + DAY_MS;

  const heatDays = Object.create(null);
  for (const row of heatmapSource) {
    const t = toMs(row.createdAt);
    if (t < heatStartMs || t >= heatEndMs) continue;
    const iso = isoDateLocal(t);
    let cell = heatDays[iso];
    if (!cell) {
      cell = { total: 0, finished: 0, bad: 0, abnormal: 0, costUsd: 0 };
      heatDays[iso] = cell;
    }
    cell.total += 1;
    if (finished(row)) {
      cell.finished += 1;
      if (isBad(row.verdict)) cell.bad += 1;
      if (isAbnormal(row.verdict)) cell.abnormal += 1;
    }
    if (row.status !== "queued" && Number.isFinite(row.cost?.usd)) cell.costUsd += row.cost.usd;
  }

  return {
    tabs,
    summary: {
      total: scoped.length,
      finished: finishedCount,
      counts,
      bad: badCount,
      abnormal: abnormalCount,
      matchRate: finishedCount ? counts.match / finishedCount : null,
      badRate: finishedCount ? badCount / finishedCount : null,
      validSamples,
      expectedSamples,
      origins: originCounts,
      targets: targetSet.size,
      providers: providerSet.size,
      badTargets: badTargetSet.size,
      cost: finishCost(costAgg),
      avgProbability: probCount ? probSum / probCount : null,
      avgElapsedMs: elapsedCount ? elapsedSum / elapsedCount : null,
      lastBadAt,
    },
    series: {
      granularity,
      from: spanStart,
      to: spanEnd,
      buckets: seriesBuckets,
    },
    breakdowns: {
      targets,
      providers: providerList,
      models: modelList,
      groups: groupList,
      origins: originList,
    },
    hours,
    timeline,
    heatmap: {
      weeks,
      startDate: isoDateLocal(heatStartMs),
      endDate: isoDateLocal(todayStart.getTime()),
      days: heatDays,
    },
  };
}
