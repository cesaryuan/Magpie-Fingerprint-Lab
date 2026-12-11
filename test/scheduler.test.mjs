import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { normalizeSchedule } from "../lib/scheduler.mjs";
import { startService } from "../lib/server.mjs";
import { openStore } from "../lib/store.mjs";

test("旧定时任务在删除、自动清理历史和重启后仍遵守每日批次上限", async () => {
  const root = mkdtempSync(join(tmpdir(), "fplab-scheduler-"));
  const dataDir = join(root, "data");
  let at = new Date(2030, 0, 2, 12).getTime();
  const options = { port: 0, configDir: root, dataDir, now: () => at, startDelayMs: 60000 };
  let service;
  try {
    const old = openStore({ dataDir });
    // 无可用协议的供应商会在入队后立即失败，无需访问任何上游。
    old.state.providers.push({ id: "p", name: "Test", source: "manual", kind: "key", endpoints: {}, keys: [], models: [{ id: "a" }, { id: "b" }] });
    old.state.settings.keepRuns = 10;
    const schedule = normalizeSchedule({ targets: [{ providerId: "p", model: "*" }], dailyMax: 2, everyMinutes: 5, jitterPct: 0 }, null, { now: at - 300000 });
    old.state.schedules.push(schedule);
    old.save();
    for (const id of ["old_a", "old_b"]) {
      old.saveRun({ id, status: "done", scheduleId: schedule.id, origin: "schedule", batchId: "old", createdAt: at - 600000 });
    }
    old.close();

    service = await startService(options);
    service.runner.remove(["old_a", "old_b"]);
    await service.scheduler.tick();
    const firstBatch = service.store.rows();
    assert.equal(firstBatch.length, 2);
    assert.ok(firstBatch.every((row) => row.verdict === "failed"));
    assert.equal(service.store.state.schedules[0].lastStatus, "failed");

    // 挤掉第二批的全部记录，让重启后的限额检查只能使用已持久化的次数。
    for (let i = 0; i < 10; i++) service.store.saveRun({ id: `manual_${i}`, status: "done", origin: "manual", createdAt: at + i + 1 });
    service.store.prune();
    assert.ok(service.store.rows().every((row) => row.origin === "manual"));
    await service.close();

    at += 3600000;
    service = await startService(options);
    await service.scheduler.tick();
    assert.ok(service.store.rows().every((row) => row.origin === "manual"));
    at = new Date(2030, 0, 3, 0, 1).getTime();
    await service.scheduler.tick();
    assert.equal(service.store.rows().filter((row) => row.origin === "schedule").length, 2);
  } finally {
    await service?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
