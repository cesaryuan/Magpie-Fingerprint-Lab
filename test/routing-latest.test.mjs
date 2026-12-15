import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { expandGroup, mergeModelIds, rebuildGroups, syncProviders } from "../lib/providers.mjs";
import { board } from "../lib/stats.mjs";

// 按真实 Magpie 文件格式准备配置和缓存，通过正常同步入口生成路由组。
async function sync(t, providers, groups, catalogs, gateway = []) {
  const configDir = mkdtempSync(join(tmpdir(), "fingerprint-routing-"));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const cacheDir = join(configDir, "cache");
  mkdirSync(join(cacheDir, "models"), { recursive: true });
  writeFileSync(join(configDir, "providers.json"), JSON.stringify({ providers, groups }));
  for (const [id, models] of Object.entries(catalogs)) {
    const entries = models.map((model) => typeof model === "string" ? { ID: model } : model);
    writeFileSync(join(cacheDir, "models", `${id}.json`), JSON.stringify({ models: entries }));
  }
  const state = { providers: [] };
  await syncProviders({ configDir, state, fetch: async () => Response.json({ data: gateway }) });
  return { configDir, state };
}

// 取分组体检和定时任务共用的可执行目标，忽略已停用或缺失的成员。
function groupTargets(state, id) {
  const group = state.groups.find((entry) => entry.id === id);
  return group ? expandGroup(state, group).targets.map((target) => target.group.ref) : [];
}

/** 模拟删除供应商后路由配置仍点名旧成员，清理历史前后看板都应忽略它。 */
test("看板排除已删除供应商及空组，保留停用成员和现有供应商的历史模型", async (t) => {
  const { state } = await sync(t, [
    { id: "live", chat: "https://live.example/v1", key: "example-key", models: ["m"] },
    { id: "paused", off: true },
  ], [
    { id: "mixed", members: ["gone/m", "live/m", "paused/m"] },
    { id: "empty", members: ["gone/m"] },
  ], {});
  const old = { status: "done", verdict: "match", providerId: "live", model: "old" };
  for (const rows of [[old, { ...old, providerId: "gone", model: "m" }], [old]]) {
    const result = board(rows, state.providers, Date.now(), {
      groups: state.groups, hiddenIds: state.hiddenProviders.map((p) => p.id),
    });
    assert.deepEqual(result.cells.map((cell) => cell.model).sort(), ["m", "old"]);
    assert.deepEqual(result.groups.map((group) => group.id), ["mixed"]);
    assert.deepEqual(result.groups[0].members.map((member) => member.ref), ["live/m", "paused/m"]);
    assert.equal(result.groups[0].summary.unchecked, 2);
    assert.equal(result.groups[0].summary.checked, 0);
  }
});

test("仅最新供应商的旧款不会被通配规则加入 GPT-6.1 Sol 路由组", async (t) => {
  const latestRelays = Array.from({ length: 6 }, (_, index) => ({
    id: `relay-${index}`, chat: "https://relay.example/v1", key: "example-key", unlisted: true, bestInFamily: true,
  }));
  const providers = [
    { id: "picked", chat: "https://picked.example/v1", key: "example-key", unlisted: true, models: ["gpt-6.1-sol"] },
    ...latestRelays,
  ];
  const groups = [
    { id: "sol-61", members: ["picked/gpt-6.1-sol", "removed/gpt-6.1-sol"], match: ["*gpt-6.1-sol"] },
    { id: "sol-62", match: ["*gpt-6.2-sol"] },
    { id: "pinned", members: ["relay-0/gpt-6.1-sol"] },
  ];
  const catalogs = Object.fromEntries(latestRelays.map(({ id }) => [id, ["gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-sol"]]));
  const { configDir, state } = await sync(t, providers, groups, catalogs);
  assert.deepEqual(groupTargets(state, "sol-61"), ["picked/gpt-6.1-sol"]);
  assert.deepEqual(groupTargets(state, "sol-62"), latestRelays.map(({ id }) => `${id}/gpt-6.2-sol`));
  assert.deepEqual(groupTargets(state, "pinned"), ["relay-0/gpt-6.1-sol"]);

  mergeModelIds(state.providers.find(({ id }) => id === "relay-0"), ["gpt-6.1-sol", "gpt-6.2-sol"]);
  rebuildGroups({ configDir, state });
  assert.deepEqual(groupTargets(state, "sol-61"), ["picked/gpt-6.1-sol"]);
  assert.deepEqual(groupTargets(state, "pinned"), ["relay-0/gpt-6.1-sol"]);
});

test("网关列表缺少分组专用模型时，只补入同家族符合仅最新的模型", async (t) => {
  const providers = [
    { id: "latest", chat: "https://relay.example/v1", key: "example-key", bestInFamily: true },
    { id: "all", chat: "https://relay.example/v1", key: "example-key" },
  ];
  const groups = [{ id: "everything", match: ["*"] }];
  const catalogs = {
    latest: [
      "gpt-6.9-sol", "gpt-6.10-sol-preview", "gpt-6.10-sol-20261130", "gpt-6.10-sol",
      "gpt-6.1-astra", "qwen3-8b", "qwen3-32b",
    ],
    all: ["gpt-6.9-sol", "gpt-6.10-sol"],
  };
  const gateway = [{ id: "latest/gpt-6.1-astra", owned_by: "latest" }];
  const { state } = await sync(t, providers, groups, catalogs, gateway);
  assert.deepEqual(new Set(groupTargets(state, "everything")), new Set([
    "latest/gpt-6.10-sol", "latest/gpt-6.1-astra", "latest/qwen3-8b", "latest/qwen3-32b",
    "all/gpt-6.9-sol", "all/gpt-6.10-sol",
  ]));
});
