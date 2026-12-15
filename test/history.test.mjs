import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { KEY_HEADER, startService } from "../lib/server.mjs";
import { filterRows, historyStats } from "../lib/stats.mjs";
import { openStore } from "../lib/store.mjs";

/** 为每次历史恢复或导出测试分配独立目录。 */
function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "fplab-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("索引写回前中断，重启保留已完成及新增的详情，并只中断仍在运行的检测", (t) => {
  const root = tempDir(t);
  const dataDir = join(root, "live");
  const snapshot = join(root, "snapshot");
  const store = openStore({ dataDir });
  const run = { id: "finished", status: "running", createdAt: 1, rounds: [] };
  store.saveRun(run);
  store.saveRun({ ...run, id: "deleted" });
  store.flush();

  store.saveRun({ ...run, status: "done", verdict: { verdict: "match" } });
  store.saveRun({ ...run, id: "new" });
  store.deleteRuns(["deleted"]);
  // 同步复制这个时间点的磁盘内容，排除正常关闭和延时写入对崩溃现场的影响。
  cpSync(dataDir, snapshot, { recursive: true });
  store.close();

  const recovered = openStore({ dataDir: snapshot });
  assert.equal(recovered.getRun("finished").status, "done");
  assert.equal(recovered.row("finished").verdict, "match");
  assert.equal(recovered.getRun("new").status, "interrupted");
  assert.equal(recovered.row("new").status, "interrupted");
  assert.equal(recovered.row("deleted"), null);
  recovered.close();
});

/** 覆盖确认期间供应商恢复，以及停用、在跑和归属未知的记录。 */
test("清理已删除供应商时拒绝过期预览，只删除仍然失去归属的历史", async (t) => {
  const root = tempDir(t);
  const service = await startService({ configDir: root, dataDir: join(root, "data"), port: 0, startDelayMs: 60000 });
  t.after(() => service.close());
  const { store } = service;
  const url = service.url + "api/runs/cleanup/orphaned";
  const headers = { [KEY_HEADER]: service.key, "content-type": "application/json" };
  store.state.hiddenProviders = [{ id: "off" }];
  for (const [id, providerId, status = "done"] of [
    ["old", "gone"], ["restored", "back"], ["hidden", "off"], ["unknown", ""],
    ["active", "gone", "running"], ["waiting", "gone", "queued"],
  ]) {
    store.saveRun({ id, target: { providerId }, status, createdAt: 1, rounds: [] });
  }
  const preview = await (await fetch(url, { headers })).json();
  assert.equal(preview.count, 2);
  store.state.providers.push({ id: "back", name: "Restored" });
  const stale = await fetch(url, { method: "POST", headers, body: JSON.stringify({ version: preview.version }) });
  assert.equal(stale.status, 409);
  assert.equal(store.rows().length, 6);
  const fresh = await (await fetch(url, { headers })).json();
  assert.deepEqual(fresh.providers, ["gone"]);
  const result = await fetch(url, { method: "POST", headers, body: JSON.stringify({ version: fresh.version }) });
  assert.equal((await result.json()).deleted, 1);
  assert.equal(store.getRun("old"), null);
  assert.equal(store.rows().length, 5);
  assert.equal((await (await fetch(url, { headers })).json()).count, 0);
});

/** 验证时间边界、最新判定、跨组去重和部分计价在看板接口中一致。 */
test("看板按时段汇总供应商检测和金额，路由组只显示时段内结果", async (t) => {
  const root = tempDir(t);
  const service = await startService({ configDir: root, dataDir: join(root, "data"), port: 0, startDelayMs: 60000 });
  t.after(() => service.close());
  const { store } = service;
  store.state.providers = [{ id: "p", models: [{ id: "m" }] }];
  store.state.groups = ["a", "b"].map((id) => ({ id, members: [{ providerId: "p", model: "m" }] }));
  for (const [createdAt, verdict, usd] of [
    [99, "match", 8], [100, "family", 0], [110, "mismatch", 1], [120, "match", null],
    [130, null, 0.25], [140, "weak", 10],
  ]) {
    store.saveRun({
      id: `r${createdAt}`, createdAt, status: verdict ? "done" : "cancelled", target: { providerId: "p", model: "m" },
      rounds: [], verdict: { verdict }, gatewayCosts: usd === null ? {} : { sample: { usd, complete: true } },
    });
  }
  const headers = { [KEY_HEADER]: service.key };
  const result = await fetch(service.url + "api/board?from=100&to=140", { headers });
  const { cells, groups, providerStats } = await result.json();
  assert.deepEqual(providerStats.p, { total: 3, bad: 2, cost: { usd: 1.25, partial: true } });
  assert.deepEqual(cells[0].recent, ["family", "mismatch", "match"]);
  assert.equal(cells[0].last.createdAt, 120);
  assert.deepEqual(groups.map((group) => group.members[0].recent), [cells[0].recent, cells[0].recent]);
  const empty = await (await fetch(service.url + "api/board?from=141", { headers })).json();
  assert.equal(empty.cells[0].last, null);
  assert.equal(empty.groups[0].summary.unchecked, 1);
  assert.deepEqual(empty.providerStats, {});
});

test("同毫秒记录可以逐页选全，预览和保存可导出超过 500 条", async (t) => {
  const root = tempDir(t);
  const service = await startService({ configDir: root, dataDir: join(root, "data"), port: 0, startDelayMs: 60000 });
  try {
    const headers = { [KEY_HEADER]: service.key, "content-type": "application/json" };
    const ids = Array.from({ length: 501 }, (_, i) => `r_${String(i).padStart(4, "0")}`);
    const at = Date.now();
    service.store.state.settings.exportDir = join(root, "export");
    // 反向写入，确保分页顺序与文件名、插入顺序无关。
    for (const id of [...ids].reverse()) service.store.saveRun({ id, status: "done", createdAt: at, rounds: [] });
    const selected = [];
    let cursor = "";
    for (let i = 0; i < 6; i++) {
      const response = await fetch(`${service.url}api/runs?limit=100${cursor}`, { headers });
      assert.equal(response.status, 200);
      const { rows, total } = await response.json();
      assert.equal(total, ids.length);
      assert.ok(rows.length > 0);
      selected.push(...rows.map((row) => row.id));
      const last = rows.at(-1);
      cursor = `&before=${last.createdAt}&beforeId=${last.id}`;
    }
    assert.deepEqual(selected.toSorted(), ids);
    const legacy = await fetch(`${service.url}api/runs?before=${at}`, { headers });
    assert.deepEqual((await legacy.json()).rows, []);

    const options = { method: "POST", headers, body: JSON.stringify({ ids: selected }) };
    const preview = await fetch(`${service.url}api/export`, options);
    assert.equal(preview.status, 200);
    assert.deepEqual((await preview.json()).runs.map((run) => run.id), selected);
    const legacyPreview = await fetch(`${service.url}api/export?ids=${selected.join(",")}`, { headers });
    assert.deepEqual((await legacyPreview.json()).runs.map((run) => run.id), selected);
    const saved = await fetch(`${service.url}api/export/save`, options);
    assert.equal(saved.status, 200);
    const { path } = await saved.json();
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).runs.map((run) => run.id), selected);
  } finally {
    await service.close();
  }
});

test("记录列表接口与筛选函数支持各字段多选及兼容单值查询", async (t) => {
  const root = tempDir(t);
  const service = await startService({ configDir: root, dataDir: join(root, "data"), port: 0, startDelayMs: 60000 });
  try {
    const headers = { [KEY_HEADER]: service.key };
    const sampleRuns = [
      { id: "r1", createdAt: 1000, status: "done", origin: "manual", target: { providerId: "p1", model: "m1" }, verdict: { verdict: "match" }, group: { id: "g1", name: "G1", ref: "p1/m1" }, rounds: [] },
      { id: "r2", createdAt: 2000, status: "done", origin: "schedule", target: { providerId: "p2", model: "m2" }, verdict: { verdict: "mismatch" }, group: { id: "g1", name: "G1", ref: "p2/m2" }, rounds: [] },
      { id: "r3", createdAt: 3000, status: "done", origin: "checkup", target: { providerId: "p3", model: "m3" }, verdict: { verdict: "weak" }, group: { id: "g2", name: "G2", ref: "p3/m3" }, rounds: [] },
      { id: "r4", createdAt: 4000, status: "done", origin: "manual", target: { providerId: "p1", model: "m2" }, verdict: { verdict: "failed" }, rounds: [] },
    ];
    for (const run of sampleRuns) service.store.saveRun(run);

    // 纯函数：单值与多值均可用
    const rows = service.store.rows();
    assert.deepEqual(filterRows(rows, { providerId: "p1" }).rows.map((r) => r.id), ["r4", "r1"]);
    assert.deepEqual(filterRows(rows, { providerId: ["p1", "p3"] }).rows.map((r) => r.id), ["r4", "r3", "r1"]);
    assert.deepEqual(filterRows(rows, { verdict: ["match", "weak"] }).rows.map((r) => r.id), ["r3", "r1"]);
    assert.deepEqual(filterRows(rows, { memberRef: ["p1/m1", "p3/m3"] }).rows.map((r) => r.id), ["r3", "r1"]);

    // HTTP 接口：重复参数多选组合
    const multi = await fetch(`${service.url}api/runs?providerId=p1&providerId=p2&model=m1&model=m2&verdict=match&verdict=mismatch&origin=manual&origin=schedule`, { headers });
    assert.equal(multi.status, 200);
    const multiData = await multi.json();
    assert.equal(multiData.total, 2);
    assert.deepEqual(multiData.rows.map((r) => r.id), ["r2", "r1"]);

    // HTTP 接口：路由组与成员多选
    const grouped = await fetch(`${service.url}api/runs?groupId=g1&groupId=g2&memberRef=p2/m2&memberRef=p3/m3`, { headers });
    assert.equal(grouped.status, 200);
    const groupedData = await grouped.json();
    assert.equal(groupedData.total, 2);
    assert.deepEqual(groupedData.rows.map((r) => r.id), ["r3", "r2"]);

    // HTTP 接口：兼容单值查询
    const single = await fetch(`${service.url}api/runs?verdict=failed`, { headers });
    assert.equal(single.status, 200);
    const singleData = await single.json();
    assert.deepEqual(singleData.rows.map((r) => r.id), ["r4"]);
  } finally {
    await service.close();
  }
});

test("记录统计纯函数正确汇总 KPI、时间分桶、维度拆分、单目标时间线和跨时段热力图", () => {
  const now = new Date(2026, 11, 15, 15, 0, 0).getTime();
  const hour = 3600_000;
  const day = 86400_000;
  const rows = [
    {
      id: "r1", createdAt: now - 10 * day, status: "done", origin: "schedule",
      providerId: "p1", providerName: "Alpha", model: "m1", rounds: 1, validSamples: 3,
      verdict: "mismatch", top: "m2", topName: "M2", probability: 0.8, elapsedMs: 12000,
      cost: { usd: 0.01, partial: false }, groupId: "g1", groupName: "G1", memberRef: "p1/m1",
    },
    {
      id: "r2", createdAt: now - 2 * hour, status: "done", origin: "manual",
      providerId: "p1", providerName: "Alpha", model: "m1", rounds: 1, validSamples: 3,
      verdict: "family", top: "m2", topName: "M2", probability: 0.7, elapsedMs: 10000,
      cost: { usd: 0.02, partial: false }, groupId: "g1", groupName: "G1", memberRef: "p1/m1",
    },
    {
      id: "r3", createdAt: now - 1 * hour, status: "done", origin: "checkup",
      providerId: "p2", providerName: "Beta", model: "m2", rounds: 2, validSamples: 5,
      verdict: "match", top: "m2", topName: "M2", probability: 0.9, elapsedMs: 8000,
      cost: null,
    },
    {
      id: "r4", createdAt: now - 30 * 60_000, status: "queued", origin: "manual",
      providerId: "p2", providerName: "Beta", model: "m2", rounds: 1, validSamples: 0,
      verdict: null,
    },
  ];

  // 全量汇总
  const all = historyStats(rows, { now });
  assert.equal(all.summary.total, 4);
  assert.equal(all.summary.finished, 3);
  assert.equal(all.summary.bad, 2);
  assert.equal(all.summary.abnormal, 2);
  assert.equal(all.summary.targets, 2);
  assert.equal(all.summary.providers, 2);
  assert.equal(all.summary.badTargets, 1);
  assert.equal(all.summary.validSamples, 11);
  assert.equal(all.summary.expectedSamples, 12);
  assert.equal(all.summary.cost.partial, true);
  assert.ok(Math.abs(all.summary.cost.usd - 0.03) < 1e-9);
  assert.ok(Math.abs(all.summary.cost.avgUsd - 0.015) < 1e-9);
  assert.equal(all.summary.lastBadAt, now - 2 * hour);
  assert.deepEqual(all.tabs, { total: 4, abnormal: 2, match: 1 });
  assert.equal(all.timeline.length, 0);
  assert.equal(all.breakdowns.targets[0].providerId, "p1");
  assert.deepEqual(all.breakdowns.targets[0].recent, ["mismatch", "family"]);
  assert.equal(all.breakdowns.targets[0].topModel.id, "m2");
  assert.equal(all.breakdowns.targets[0].topModel.count, 2);
  assert.equal(all.breakdowns.providers.find((p) => p.providerId === "p1").badModelsCount, 1);
  assert.equal(all.breakdowns.groups.length, 1);
  assert.equal(all.hours.reduce((s, h) => s + h.total, 0), 3);
  assert.equal(all.series.buckets.reduce((s, b) => s + b.total, 0), 4);

  // 限定 24h 且只看异常：tabs 仍反映当前时段全量计数，热力图不受 24h 截断（仍含 10 天前 r1）
  const recentBad = historyStats(rows, {
    from: now - day,
    to: now,
    verdict: ["mismatch", "family", "weak", "failed"],
    now,
  });
  assert.equal(recentBad.series.granularity, "hour");
  assert.deepEqual(recentBad.tabs, { total: 3, abnormal: 1, match: 1 });
  assert.equal(recentBad.summary.total, 1);
  assert.equal(recentBad.summary.bad, 1);
  assert.equal(recentBad.timeline.length, 1);
  assert.equal(Object.keys(recentBad.heatmap.days).length, 2);
});

test("记录统计 HTTP 接口 /api/runs/stats 支持筛选参数并与 /api/runs/:id 互不冲突", async (t) => {
  const root = tempDir(t);
  const service = await startService({ configDir: root, dataDir: join(root, "data"), port: 0, startDelayMs: 60000 });
  try {
    const headers = { [KEY_HEADER]: service.key };
    const now = Date.now();
    service.store.saveRun({
      id: "s1", createdAt: now - 3600_000, status: "done", origin: "manual",
      target: { providerId: "p1", providerName: "P1", model: "m1" },
      verdict: { verdict: "mismatch", probability: 0.82, top: { model: "fake-m", display_name: "Fake M" } },
      rounds: [], gatewayCosts: { a: { usd: 0.005, complete: true } },
    });
    service.store.saveRun({
      id: "s2", createdAt: now - 1800_000, status: "done", origin: "schedule",
      target: { providerId: "p1", providerName: "P1", model: "m1" },
      verdict: { verdict: "match", probability: 0.91, top: { model: "m1", display_name: "M1" } },
      rounds: [], gatewayCosts: { a: { usd: 0.004, complete: true } },
    });

    const res = await fetch(`${service.url}api/runs/stats?providerId=p1&model=m1`, { headers });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.summary.total, 2);
    assert.equal(data.summary.bad, 1);
    assert.equal(data.timeline.length, 2);
    assert.equal(data.breakdowns.targets.length, 1);

    // 确认单条记录详情接口仍然正常
    const detail = await fetch(`${service.url}api/runs/s1`, { headers });
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).id, "s1");
  } finally {
    await service.close();
  }
});
