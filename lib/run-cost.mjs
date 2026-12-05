// 用 Magpie 的用量账本给每次检测保存一份 USD 花费快照。
import { setTimeout as delay } from "node:timers/promises";

const PAGE_SIZE = 500;

// 每次取样使用独立会话，便于区分并行样本、续跑和重取，且能一次查到同一检测的全部记录。
export function costSessionPrefix(runId) {
  return `fingerprint-lab-${runId}`;
}

// 有账本记录的零费用和没有价格是两种状态。未全部入账时保留已知小计。
export function summarizeRunCost(sessions, legacy) {
  const attempts = Object.values(sessions || {});
  if (!attempts.length) return null;
  const known = attempts.filter((attempt) => Number.isFinite(attempt?.usd));
  const priced = attempts.filter((attempt) => attempt?.complete).length;
  return {
    usd: known.length ? known.reduce((sum, attempt) => sum + attempt.usd, 0) : null,
    partial: Boolean(legacy) || priced < attempts.length,
  };
}

// 按会话精确归属账本行，包含网关为同一个样本记录的各次上游重试。
async function readCosts(base, run, fetchImpl, signal) {
  const rows = new Map();
  const url = new URL(`${base}/magpie/usage/requests`);
  url.searchParams.set("q", costSessionPrefix(run.id));
  url.searchParams.set("limit", String(PAGE_SIZE));
  url.searchParams.set("period", "30d");
  for (let offset = 0; ; offset += PAGE_SIZE) {
    url.searchParams.set("offset", String(offset));
    const response = await fetchImpl(url.href, { signal, redirect: "error" });
    if (!response.ok) {
      if (response.status < 500 && response.status !== 429) return null;
      throw new Error(`HTTP ${response.status}`);
    }
    const page = await response.json();
    if (!Array.isArray(page.rows)) throw new Error("invalid usage response");
    for (const row of page.rows) {
      if (!Object.hasOwn(run.gatewayCosts, row.session)) continue;
      const attempt = rows.get(row.session) || { usd: null, final: false, unpriced: false };
      const priced = row.priced === true && Number.isFinite(row.cost) && row.cost >= 0;
      const final = row.handed_on !== true;
      if (priced) attempt.usd = (attempt.usd ?? 0) + row.cost;
      if (final) attempt.final = true;
      if (!priced && (final || row.in || row.out || row.cache_read || row.cache_write)) attempt.unpriced = true;
      rows.set(row.session, attempt);
    }
    if (page.rows.length < PAGE_SIZE || offset + PAGE_SIZE >= page.total) return rows;
  }
}

// 流式结束或中止时账本可能稍晚写下最后一行。短暂重查仍未入账的样本，保留之前已经记录的金额。
export async function refreshRunCost(run, base, fetchImpl, log) {
  const sessionIds = Object.keys(run.gatewayCosts || {});
  if (!sessionIds.some((id) => !run.gatewayCosts[id]?.final)) return;
  const signal = AbortSignal.timeout(3000);
  let failure;
  for (const wait of [0, 250, 750]) {
    if (wait) await delay(wait);
    if (signal.aborted) break;
    try {
      const rows = await readCosts(base, run, fetchImpl, signal);
      failure = null;
      if (!rows) break;
      for (const id of sessionIds) {
        const row = rows.get(id);
        if (!row || run.gatewayCosts[id]?.final) continue;
        run.gatewayCosts[id] = { usd: row.usd, final: row.final, complete: row.final && !row.unpriced && row.usd !== null };
      }
      if (sessionIds.every((id) => run.gatewayCosts[id]?.final)) break;
    } catch (error) {
      // 多个检测同时结束时，Magpie 可能短暂拒绝账本查询，等下一次重查。
      failure = error;
    }
  }
  if (failure) log("warn", `reading Magpie usage for run ${run.id} failed: ${failure.message}`);
}
