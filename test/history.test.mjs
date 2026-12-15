import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { KEY_HEADER, startService } from "../lib/server.mjs";
import { filterRows } from "../lib/stats.mjs";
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
