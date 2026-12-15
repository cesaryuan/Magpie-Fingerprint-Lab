// 看板和趋势的统计：全是 RunRow 数组上的纯函数。
// 判定只算跑完的检测（status = 'done'）；“坏” = 判定为 mismatch 或 family。

export const VERDICTS = ["match", "weak", "family", "mismatch", "unlisted", "failed"];
export const RECENT = 12;

const BAD = new Set(["mismatch", "family"]);
export const isBad = (verdict) => BAD.has(verdict);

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
