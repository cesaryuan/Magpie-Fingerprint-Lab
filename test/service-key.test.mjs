import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { KEY_HEADER, startService } from "../lib/server.mjs";

function rawGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpGet(url, { headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
  });
}

function stubEngine() {
  return {
    engine: {
      LANGS: ["en", "zh"],
      defaultClients: () => [],
      readMagpieClientShapes: () => ({}),
      generateChallenges: () => [],
      sampleOnce: async () => ({}),
      judge: () => ({}),
      checkSdkUpdate: async () => ({ current: "0.0.0", latest: "0.0.0", updated: false }),
    },
    sdk: null,
    sdkVersion: "0.0.0",
    bank: {
      info: () => ({ loaded: true, builtAt: null, sha256: null, models: [], checkedAt: null, updatedAt: null, source: null, sdkVersion: "0.0.0" }),
      check: async () => ({ changed: false, builtAt: null, previousBuiltAt: null }),
      analyze: async () => ({}),
      detector: async () => ({}),
    },
  };
}

test("服务重启后复用持久化口令，旧页面不会因重启报 401，错误口令仍被拦截", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "fplab-key-"));
  const configDir = join(root, "config");
  const dataDir = join(root, "data");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const first = await startService({ port: 0, configDir, dataDir, engine: stubEngine(), startDelayMs: 0 });
  t.after(() => first.close());
  const keyFile = join(dataDir, "service.key");
  const firstKey = first.key;
  assert.equal(readFileSync(keyFile, "utf8").trim(), firstKey);

  // 导航请求拿到注入的口令，非导航请求被拦截
  const navRes = await rawGet(first.url, { "sec-fetch-mode": "navigate" });
  assert.equal(navRes.status, 200);
  assert.ok(navRes.text.includes(`<meta name="fplab-key" content="${firstKey}">`));

  const corsRes = await rawGet(first.url, { "sec-fetch-mode": "cors" });
  assert.equal(corsRes.status, 403);

  await first.close();

  // 重启服务：使用同一数据目录，应复用同一把口令
  const second = await startService({ port: 0, configDir, dataDir, engine: stubEngine(), startDelayMs: 0 });
  t.after(() => second.close());
  assert.equal(second.key, firstKey);

  // 用第一次拿到的口令请求重启后的接口应直接成功
  const okRes = await fetch(`${second.url}api/bootstrap`, { headers: { [KEY_HEADER]: firstKey } });
  assert.equal(okRes.status, 200);

  // 缺少或错误口令依然返回 401
  const badRes = await fetch(`${second.url}api/bootstrap`, { headers: { [KEY_HEADER]: "wrong-key" } });
  assert.equal(badRes.status, 401);
  const badJson = await badRes.json();
  assert.equal(badJson.error, `unauthorized: send the ${KEY_HEADER} header`);
});

test("损坏的 service.key 会在启动时自动重建为合法口令", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "fplab-key-corrupt-"));
  const configDir = join(root, "config");
  const dataDir = join(root, "data");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const first = await startService({ port: 0, configDir, dataDir, engine: stubEngine(), startDelayMs: 0 });
  t.after(() => first.close());
  const firstKey = first.key;
  await first.close();

  const keyFile = join(dataDir, "service.key");
  writeFileSync(keyFile, "bad key!!\n", "utf8");

  const second = await startService({ port: 0, configDir, dataDir, engine: stubEngine(), startDelayMs: 0 });
  t.after(() => second.close());

  assert.notEqual(second.key, firstKey);
  assert.match(second.key, /^[A-Za-z0-9_-]{24,128}$/);
  assert.equal(readFileSync(keyFile, "utf8").trim(), second.key);
});
