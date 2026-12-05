import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sampleOnce } from "../lib/engine/sampler.mjs";
import { createRunner } from "../lib/runs.mjs";
import { openStore } from "../lib/store.mjs";

// 通过真实取样、检测编排和存储，用模拟网关回传按会话标记的账本价格。
function costFixture(t, prices, { delayFirstRead = false } = {}) {
  const configDir = mkdtempSync(join(tmpdir(), "fingerprint-cost-"));
  const store = openStore({ dataDir: configDir });
  store.state.providers = [{
    id: "relay", name: "Relay", source: "magpie", kind: "gateway",
    endpoints: { responses: "http://127.0.0.1:3425/v1" },
    models: [{ id: "model", apis: ["responses"] }],
  }];
  const ledger = [];
  const sessions = [];
  const sdk = {
    // 创建可走到真实取样传输层的 Responses 请求。
    buildRequest: ({ baseUrl, model }) => ({ url: `${baseUrl}/responses`, headers: {}, body: { model } }),
    // 将模拟响应的数字转成取样可计数的列表。
    parseNumbers: (text) => (text.match(/\d+/g) || []).map(Number),
  };
  const numbers = Array.from({ length: 100 }, (_, index) => index + 1).join(" ");

  // 模拟 Magpie 的生成响应及其写入的账本行。
  async function generate(_url, { headers }) {
    const session = new Headers(headers).get("X-Magpie-Session");
    assert.ok(session);
    assert.ok(!sessions.includes(session), "each request, including a resample, has its own session");
    sessions.push(session);
    ledger.push(...prices[sessions.length - 1].map((row) => ({ ...row, session })));
    return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: numbers }] }] });
  }

  let reads = 0;
  // 模拟搜索接口，并带入一个前缀相近的无关请求以检查精确关联。
  async function usage(address) {
    const url = new URL(address);
    assert.equal(url.pathname, "/v1/magpie/usage/requests");
    const q = url.searchParams.get("q");
    assert.ok(q);
    assert.ok(sessions.every((id) => id.startsWith(q)));
    reads++;
    if (delayFirstRead && reads === 1) return Response.json({ rows: [], total: 0 });
    if (delayFirstRead && reads === 2) return new Response(null, { status: 503 });
    const rows = [...ledger, { session: `${q}_other`, priced: true, cost: 100 }];
    return Response.json({ rows, total: rows.length });
  }

  const runner = createRunner({
    configDir, store, fetch: usage, emit: () => {},
    getEngine: () => ({
      sdk, bank: { info: async () => ({}) },
      engine: { sampleOnce: (input) => sampleOnce({ ...input, deps: { fetch: generate } }) },
    }),
  });
  t.after(() => {
    runner.close();
    store.flush();
    rmSync(configDir, { recursive: true, force: true });
  });
  return { runner, store };
}

// 等到检测按正常入口跑完，确保花费已随记录落盘。
async function runDetection(runner, count) {
  const settled = new Promise((resolve) => {
    const off = runner.onSettled((run) => { off(); resolve(run); });
  });
  await runner.createRuns({
    targets: [{ providerId: "relay", model: "model" }],
    config: { rounds: 1, api: "responses", client: "standard", stream: false, autoVerify: false },
    challenges: Array.from({ length: count }, () => ({ expected_count: 100, prompt: "Generate 100 numbers", lang: "en" })),
  });
  return settled;
}

test("记录保存账本合计，包含网关重试、延迟入账和后来重取的样本", { timeout: 5000 }, async (t) => {
  const { runner, store } = costFixture(t, [
    [{ priced: true, cost: 0.001, handed_on: true }, { priced: true, cost: 0.002 }],
    [{ priced: true, cost: 0 }],
    [{ priced: true, cost: 0.003 }],
  ], { delayFirstRead: true });
  const run = await runDetection(runner, 2);
  assert.deepEqual(store.row(run.id).cost, { usd: 0.003, partial: false });
  assert.deepEqual(store.getRun(run.id).cost, store.row(run.id).cost);

  await runner.resample(run.id, 0, 0).done;
  assert.deepEqual(store.getRun(run.id).cost, { usd: 0.006, partial: false });
});

test("零花费显示为零，只有部分请求可定价时保留已知小计", { timeout: 5000 }, async (t) => {
  const { runner, store } = costFixture(t, [
    [{ priced: true, cost: 0 }],
    [{ priced: false, cost: 0 }],
  ]);
  const run = await runDetection(runner, 2);
  assert.deepEqual(store.row(run.id).cost, { usd: 0, partial: true });
  assert.deepEqual(store.getRun(run.id).cost, store.row(run.id).cost);
});
