import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isNetworkError, isNetworkErrorText, sampleOnce } from "../lib/engine/sampler.mjs";
import { createRunner } from "../lib/runs.mjs";
import { openStore } from "../lib/store.mjs";

const NUMBERS = Array.from({ length: 100 }, (_, i) => i + 1).join(", ");
const CHALLENGES = [
  { id: "c1", expected_count: 100, prompt: "Generate 100 numbers p1", lang: "en" },
  { id: "c2", expected_count: 100, prompt: "Generate 100 numbers p2", lang: "en" },
  { id: "c3", expected_count: 100, prompt: "Generate 100 numbers p3", lang: "en" },
];

const slotIndexFromBody = (body) => {
  const prompt = body?.input ?? body?.messages?.[0]?.content ?? "";
  if (String(prompt).includes("p1")) return 0;
  if (String(prompt).includes("p2")) return 1;
  if (String(prompt).includes("p3")) return 2;
  return 0;
};

const jsonDoneResponse = (text = NUMBERS) =>
  Response.json({
    id: "resp_ok",
    model: "model",
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text }] }],
  });

function sseResponse(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        if (chunk instanceof Error) {
          controller.error(chunk);
          return;
        }
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function hangingSseResponse(firstChunk) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      if (firstChunk) controller.enqueue(encoder.encode(firstChunk));
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function hangingFetch(_url, init) {
  return new Promise((_, reject) => {
    const onAbort = () => reject(init.signal?.reason || new DOMException("Aborted", "AbortError"));
    if (init.signal?.aborted) return onAbort();
    init.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createFixture(t, {
  fetchHandler,
  usageFetch,
  viaGateway = false,
  endpoints = { responses: "http://127.0.0.1:3425/v1" },
  apis = ["responses"],
  retryDelaysMs = [0, 0],
  maxNetworkRetries,
  timeoutMsOverride,
  onAnalyze,
  emit = () => {},
  useRealTransport = false,
} = {}) {
  const configDir = mkdtempSync(join(tmpdir(), "fingerprint-retry-"));
  const store = openStore({ dataDir: configDir });
  store.state.settings.viaGateway = viaGateway;
  store.state.providers = [{
    id: "relay",
    name: "Relay",
    source: viaGateway ? "magpie" : "manual",
    kind: viaGateway ? "gateway" : "key",
    endpoints,
    keys: [],
    models: [{ id: "model", apis }],
  }];
  if (!viaGateway) store.writeSecrets({ relay: [] });

  const sdk = {
    buildRequest: ({ baseUrl, model, api }, prompt) => ({
      url: `${baseUrl}/${api === "chat_completions" ? "chat/completions" : api}`,
      headers: {},
      body: { model, input: prompt },
    }),
    parseNumbers: (text) => (text.match(/\d+/g) || []).map(Number),
  };

  let generatedSeq = 0;
  const runner = createRunner({
    configDir,
    store,
    emit,
    fetch: usageFetch || (async () => Response.json({ rows: [], total: 0 })),
    retryDelaysMs,
    ...(maxNetworkRetries !== undefined ? { maxNetworkRetries } : {}),
    getEngine: () => ({
      sdk,
      sdkVersion: "0.0.0-test",
      bank: {
        info: async () => ({ models: [{ model: "model", display_name: "Model" }] }),
        analyze: async (outputs) => {
          onAnalyze?.(outputs);
          return {
            decision: outputs.every((o) => o.text) ? "scored" : "partial",
            prediction: "model",
            prediction_name: "Model",
            used_outputs: outputs.filter((o) => o.text).length,
            probability: 0.95,
            results: [{ model: "model", display_name: "Model", probability: 0.95, score: 1 }],
          };
        },
      },
      engine: {
        generateChallenges: ({ count = 3 }) => {
          const roundId = ++generatedSeq;
          return Array.from({ length: count }, (_, i) => ({
            id: `gen_${roundId}_${i}`,
            expected_count: 100,
            prompt: `Generate 100 numbers p${i + 1} round-${roundId}`,
            lang: "en",
          }));
        },
        sampleOnce: (input) => {
          const next = timeoutMsOverride !== undefined
            ? { ...input, config: { ...input.config, timeoutMs: timeoutMsOverride } }
            : input;
          return useRealTransport ? sampleOnce(next) : sampleOnce({ ...next, deps: { fetch: fetchHandler } });
        },
        judge: ({ claimed, analysis }) => ({
          verdict: "match",
          label: { zh: "一致", en: "Match" },
          matched: { model: claimed, display_name: "Model" },
          top: analysis?.results?.[0] || null,
          probability: analysis?.probability ?? null,
          reason: "ok",
          reasonI18n: { zh: "ok", en: "ok" },
          partial: analysis?.decision === "partial",
        }),
        aggregateRounds: (analyses) => {
          const valid = analyses.filter(Boolean);
          return valid[0] ? { ...valid[0], rounds: analyses.length, agreement: valid.length / analyses.length } : null;
        },
      },
    }),
  });

  t.after(() => {
    runner.close();
    store.flush();
    rmSync(configDir, { recursive: true, force: true });
  });

  return { runner, store };
}

async function runUntilSettled(runner, { config = {}, challenges = CHALLENGES, targets = [{ providerId: "relay", model: "model" }] } = {}) {
  const settled = new Promise((resolve) => {
    const off = runner.onSettled((run) => {
      off();
      resolve(run);
    });
  });
  const { runs } = await runner.createRuns({
    targets,
    config: { rounds: 1, api: "responses", client: "standard", stream: false, autoVerify: true, ...config },
    challenges,
  });
  return { runId: runs[0].id, settled };
}

test("一轮 3 次中部分因网络问题失败时自动重试最多 2 次并合并评分", { timeout: 5000 }, async (t) => {
  const calls = [0, 0, 0];
  let analyzedOutputs = null;
  const { runner, store } = createFixture(t, {
    onAnalyze: (outputs) => { analyzedOutputs = outputs; },
    fetchHandler: async (_url, init) => {
      const slot = slotIndexFromBody(JSON.parse(init.body));
      calls[slot]++;
      if (slot === 1 && calls[slot] === 1) {
        throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      }
      if (slot === 2 && calls[slot] === 1) {
        return new Response("bad gateway", { status: 502 });
      }
      if (slot === 2 && calls[slot] === 2) {
        throw Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
      }
      return jsonDoneResponse();
    },
  });

  const { settled } = await runUntilSettled(runner);
  const run = await settled;

  assert.deepEqual(calls, [1, 2, 3]);
  const samples = run.rounds[0].samples;
  assert.equal(samples[0].state, "done");
  assert.equal(samples[0].retries, undefined);
  assert.equal(samples[1].state, "done");
  assert.equal(samples[1].retries, 1);
  assert.equal(samples[2].state, "done");
  assert.equal(samples[2].retries, 2);
  assert.equal(store.row(run.id).validSamples, 3);
  assert.equal(run.verdict.verdict, "match");
  assert.equal(analyzedOutputs.length, 3);
  assert.ok(analyzedOutputs.every((o) => Boolean(o.text)));
});

test("网络失败重试上限为 2 次（共 3 次尝试），不波及同轮另外两次", { timeout: 5000 }, async (t) => {
  const calls = [0, 0, 0];
  const { runner, store } = createFixture(t, {
    fetchHandler: async (_url, init) => {
      const slot = slotIndexFromBody(JSON.parse(init.body));
      calls[slot]++;
      if (slot === 0) throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      return jsonDoneResponse();
    },
  });

  const { settled } = await runUntilSettled(runner);
  const run = await settled;

  assert.deepEqual(calls, [3, 1, 1]);
  const samples = run.rounds[0].samples;
  assert.equal(samples[0].state, "rejected");
  assert.equal(samples[0].retries, 2);
  assert.equal(samples[0].networkError, true);
  assert.equal(samples[1].state, "done");
  assert.equal(samples[2].state, "done");
  assert.equal(store.row(run.id).validSamples, 2);
});

test("非网络错误不会自动重试，且网络错误后遇非网络错误立即停止重试", { timeout: 10000 }, async (t) => {
  const cases = [
    {
      name: "HTTP 400 with timeout word in body",
      config: { stream: false },
      handler: async () => Response.json({ error: { message: "invalid timeout parameter" } }, { status: 400 }),
    },
    {
      name: "HTTP 401",
      config: { stream: false },
      handler: async () => new Response("unauthorized", { status: 401 }),
    },
    {
      name: "HTTP 429",
      config: { stream: false },
      handler: async () => new Response("rate limited", { status: 429 }),
    },
    {
      name: "HTTP 500",
      config: { stream: false },
      handler: async () => new Response("internal server error", { status: 500 }),
    },
    {
      name: "Too few valid numbers",
      config: { stream: false },
      handler: async () => jsonDoneResponse("1, 2, 3, 4, 5"),
    },
    {
      name: "Model refusal",
      config: { stream: false, api: "chat_completions" },
      handler: async () => Response.json({ choices: [{ message: { content: "", refusal: "no" }, finish_reason: "refusal" }] }),
    },
    {
      name: "Invalid JSON (SyntaxError)",
      config: { stream: false },
      handler: async () => new Response("{bad json", { status: 200, headers: { "content-type": "application/json" } }),
    },
    {
      name: "CERT_HAS_EXPIRED inside fetch failed",
      config: { stream: false },
      handler: async () => {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }) });
      },
    },
    {
      name: "SSE upstream error",
      config: { stream: true },
      handler: async () => sseResponse(['data: {"error":{"message":"bad model"}}\n\n']),
    },
    {
      name: "SSE upstream x509 certificate error",
      config: { stream: true },
      handler: async () => sseResponse(['data: {"type":"error","error":{"message":"dial tcp 1.2.3.4:443: x509: certificate signed by unknown authority"}}\n\n']),
    },
    {
      name: "HTTP 400 with connection lost text",
      config: { stream: false },
      handler: async () => Response.json({ error: { message: "connection lost" } }, { status: 400 }),
    },
    {
      name: "SSE response.failed with non-network error",
      config: { stream: true },
      handler: async () => sseResponse(['data: {"type":"response.failed","response":{"error":{"code":"rate_limit_exceeded","message":"too many requests"}}}\n\n']),
    },
    {
      name: "finish_reason length without reaching expected",
      config: { stream: false, api: "chat_completions" },
      handler: async () => Response.json({
        choices: [{ message: { content: Array.from({ length: 85 }, (_, i) => i + 1).join(" ") }, finish_reason: "length" }],
      }),
    },
  ];

  for (const item of cases) {
    let calls = 0;
    const { runner } = createFixture(t, {
      endpoints: { responses: "http://127.0.0.1:3425/v1", chat_completions: "http://127.0.0.1:3425/v1" },
      apis: ["responses", "chat_completions"],
      fetchHandler: async () => {
        calls++;
        return item.handler();
      },
    });
    const { settled } = await runUntilSettled(runner, {
      config: item.config,
      challenges: [CHALLENGES[0]],
    });
    const run = await settled;
    assert.equal(calls, 1, `${item.name}: expected exactly 1 call, got ${calls}`);
    assert.equal(run.rounds[0].samples[0].state, "rejected", `${item.name}: expected rejected`);
    assert.equal(run.rounds[0].samples[0].retries, undefined, `${item.name}: retries must be undefined`);
    assert.equal(run.rounds[0].samples[0].networkError, undefined, `${item.name}: networkError false should be stripped`);
  }

  // 302 redirect via real sample-transport
  const server = http.createServer((_req, res) => {
    res.writeHead(302, { Location: "http://127.0.0.1/other" });
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let redirectHits = 0;
  server.on("request", () => { redirectHits++; });
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const port = server.address().port;
  {
    const { runner } = createFixture(t, {
      viaGateway: false,
      endpoints: { responses: `http://127.0.0.1:${port}/v1` },
      useRealTransport: true,
    });
    const { settled } = await runUntilSettled(runner, { challenges: [CHALLENGES[0]] });
    const run = await settled;
    assert.equal(redirectHits, 1);
    assert.equal(run.rounds[0].samples[0].state, "rejected");
    assert.equal(run.rounds[0].samples[0].retries, undefined);
  }

  // Network error on attempt 0 followed by HTTP 401 on retry 1 -> stops at 2 calls
  {
    let calls = 0;
    const { runner } = createFixture(t, {
      fetchHandler: async () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        return new Response("unauthorized", { status: 401 });
      },
    });
    const { settled } = await runUntilSettled(runner, { challenges: [CHALLENGES[0]] });
    const run = await settled;
    assert.equal(calls, 2);
    assert.equal(run.rounds[0].samples[0].state, "rejected");
    assert.equal(run.rounds[0].samples[0].retries, 1);
    assert.equal(run.rounds[0].samples[0].httpStatus, 401);
    assert.equal(run.rounds[0].samples[0].networkError, undefined);
  }

  // Text classifier boundary check
  assert.equal(isNetworkErrorText("account terminated"), false);
  assert.equal(isNetworkErrorText("terminated"), true);
  assert.equal(isNetworkErrorText("WYZ - CC: connection lost mid-reply (http2: client connection lost)"), true);
  assert.equal(isNetworkErrorText("http2: server sent GOAWAY and closed the connection"), true);
  assert.equal(isNetworkErrorText("context deadline exceeded"), true);
  assert.equal(isNetworkErrorText("write tcp 127.0.0.1:1234->1.2.3.4:443: broken pipe"), true);
  assert.equal(isNetworkErrorText("upstream connect error or disconnect/reset before headers"), true);
  assert.equal(isNetworkErrorText("Post \"https://api.example.com\": EOF"), true);
  assert.equal(isNetworkErrorText("Service temporarily unavailable, please retry shortly（服务暂时不可用，请稍后重试。）"), true);
  assert.equal(isNetworkErrorText("service_unavailable"), true);
  assert.equal(isNetworkErrorText("model is unavailable in your region"), false);
  assert.equal(isNetworkErrorText("Upstream error: bad model"), false);
  assert.equal(isNetworkErrorText("dial tcp 1.2.3.4:443: x509: certificate signed by unknown authority"), false);
  assert.equal(isNetworkError(new TypeError("fetch failed", { cause: Object.assign(new Error("expired"), { code: "CERT_HAS_EXPIRED" }) })), false);
});

test("各类网络失败均可触发重试并成功恢复", { timeout: 10000 }, async (t) => {
  const sseOkChunk = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "1, 2, 3" })}\n\n`;
  const sseDone = `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: NUMBERS }] }] } })}\n\n`;

  const cases = [
    {
      name: "ECONNRESET",
      config: { stream: false },
      fail: async () => { throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }); },
      succeed: async () => jsonDoneResponse(),
    },
    {
      name: "ENOTFOUND",
      config: { stream: false },
      fail: async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.example"), { code: "ENOTFOUND" }) }); },
      succeed: async () => jsonDoneResponse(),
    },
    {
      name: "AggregateError ECONNREFUSED",
      config: { stream: false },
      fail: async () => { throw new AggregateError([Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })], "All promises were rejected"); },
      succeed: async () => jsonDoneResponse(),
    },
    {
      name: "bare TypeError fetch failed",
      config: { stream: false },
      fail: async () => { throw new TypeError("fetch failed"); },
      succeed: async () => jsonDoneResponse(),
    },
    {
      name: "Bun FailedToOpenSocket",
      config: { stream: false },
      fail: async () => { throw Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "FailedToOpenSocket" }); },
      succeed: async () => jsonDoneResponse(),
    },
    ...([408, 502, 503, 504, 524].map((status) => ({
      name: `HTTP ${status}`,
      config: { stream: false },
      fail: async () => new Response(`http ${status}`, { status }),
      succeed: async () => jsonDoneResponse(),
    }))),
    {
      name: "first_byte timeout",
      config: { stream: true },
      timeoutMsOverride: 50,
      fail: hangingFetch,
      succeed: async () => sseResponse([sseDone]),
    },
    {
      name: "stream_idle timeout",
      config: { stream: true },
      timeoutMsOverride: 50,
      fail: async () => hangingSseResponse(sseOkChunk),
      succeed: async () => sseResponse([sseDone]),
    },
    {
      name: "mid-stream SSE socket drop",
      config: { stream: true },
      fail: async () => sseResponse([sseOkChunk, Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })]),
      succeed: async () => sseResponse([sseDone]),
    },
    {
      name: "clean SSE EOF missing finish status",
      config: { stream: true },
      fail: async () => sseResponse([sseOkChunk]),
      succeed: async () => sseResponse([sseDone]),
    },
    {
      name: "SSE truncated trailing JSON after sawData",
      config: { stream: true },
      fail: async () => sseResponse([sseOkChunk, 'data: {"type":"response.output_text.delta"']),
      succeed: async () => sseResponse([sseDone]),
    },
    {
      name: "response.json ECONNRESET drop",
      config: { stream: false },
      fail: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => Promise.reject(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })),
      }),
      succeed: async () => jsonDoneResponse(),
    },
    {
      name: "response.json terminated drop",
      config: { stream: false },
      fail: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => Promise.reject(new TypeError("terminated")),
      }),
      succeed: async () => jsonDoneResponse(),
    },
    {
      name: "SSE upstream error: Magpie HTTP/2 connection lost mid-reply",
      config: { stream: true, api: "messages" },
      fail: async () => sseResponse([
        'data: {"type":"message_start","message":{"id":"msg_1","model":"wyz-cc/claude-opus-5-5"}}\n\n',
        'data: {"type":"error","error":{"message":"WYZ - CC: connection lost mid-reply (http2: client connection lost)"}}\n\n',
      ]),
      succeed: async () => sseResponse([
        'data: {"type":"message_start","message":{"id":"msg_2","model":"wyz-cc/claude-opus-5-5"}}\n\n',
        `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: NUMBERS } })}\n\n`,
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
        'data: {"type":"message_stop"}\n\n',
      ]),
    },
    {
      name: "SSE upstream error: Go EOF / i/o timeout / GOAWAY / broken pipe",
      config: { stream: true },
      fail: async () => sseResponse(['data: {"type":"error","error":{"message":"Post \\"https://api.example.com/v1/responses\\": EOF"}}\n\n']),
      succeed: async () => sseResponse([sseDone]),
    },
    {
      name: "SSE response.failed with upstream network drop",
      config: { stream: true },
      fail: async () => sseResponse(['data: {"type":"response.failed","response":{"error":{"message":"dial tcp 10.0.0.1:443: i/o timeout"}}}\n\n']),
      succeed: async () => sseResponse([sseDone]),
    },
    {
      name: "SSE response.failed with service temporarily unavailable",
      config: { stream: true },
      fail: async () => sseResponse(['data: {"type":"response.failed","response":{"error":{"message":"Service temporarily unavailable, please retry shortly（服务暂时不可用，请稍后重试。）"}}}\n\n']),
      succeed: async () => sseResponse([sseDone]),
    },
    {
      name: "HTTP 500 wrapping upstream connection lost",
      config: { stream: false },
      fail: async () => Response.json({ error: { message: "WYZ - CC: connection lost mid-reply (http2: client connection lost)" } }, { status: 500 }),
      succeed: async () => jsonDoneResponse(),
    },
  ];

  for (const item of cases) {
    let calls = 0;
    const { runner } = createFixture(t, {
      endpoints: { responses: "http://127.0.0.1:3425/v1", messages: "http://127.0.0.1:3425/v1" },
      apis: ["responses", "messages"],
      timeoutMsOverride: item.timeoutMsOverride,
      fetchHandler: async (url, init) => {
        calls++;
        return calls === 1 ? item.fail(url, init) : item.succeed(url, init);
      },
    });
    const { settled } = await runUntilSettled(runner, {
      config: item.config,
      challenges: [CHALLENGES[0]],
    });
    const run = await settled;
    assert.equal(calls, 2, `${item.name}: expected 2 calls (1 retry)`);
    assert.equal(run.rounds[0].samples[0].state, "done", `${item.name}: expected done after retry`);
    assert.equal(run.rounds[0].samples[0].retries, 1, `${item.name}: expected retries === 1`);
  }
});

test("重试退避期间取消可立即中止，之后恢复只补跑被停止的样本", { timeout: 5000 }, async (t) => {
  const calls = [0, 0, 0];
  let failSlot0 = true;
  let notifyBackoff;
  const backoffEntered = new Promise((resolve) => { notifyBackoff = resolve; });

  const { runner } = createFixture(t, {
    retryDelaysMs: [5000, 5000],
    emit: (name, data) => {
      if (name === "run") {
        const samples = data?.rounds?.[0]?.samples || [];
        if (samples[0]?.state === "waiting" && samples[0]?.retries === 1
          && samples[1]?.state === "done" && samples[2]?.state === "done") {
          notifyBackoff?.();
        }
      }
    },
    fetchHandler: async (_url, init) => {
      const slot = slotIndexFromBody(JSON.parse(init.body));
      calls[slot]++;
      if (slot === 0 && failSlot0) {
        throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      }
      return jsonDoneResponse();
    },
  });

  const { runId, settled } = await runUntilSettled(runner);
  await backoffEntered;
  const cancelAt = Date.now();
  runner.cancel(runId);
  const cancelledRun = await settled;
  assert.ok(Date.now() - cancelAt < 1000, "cancel during backoff should settle promptly");
  assert.equal(cancelledRun.status, "cancelled");
  assert.equal(cancelledRun.rounds[0].samples[0].state, "stopped");
  assert.equal(cancelledRun.rounds[0].samples[0].retries, undefined);
  assert.equal(cancelledRun.rounds[0].samples[1].state, "done");
  assert.equal(cancelledRun.rounds[0].samples[2].state, "done");

  failSlot0 = false;
  const resumedSettled = new Promise((resolve) => {
    const off = runner.onSettled((run) => {
      off();
      resolve(run);
    });
  });
  runner.resume(runId);
  const resumedRun = await resumedSettled;
  assert.equal(resumedRun.status, "done");
  assert.equal(resumedRun.rounds[0].samples[0].state, "done");
  assert.deepEqual(calls, [2, 1, 1]);
});

test("第三轮停止后续跑保留前两轮的样本和投票", { timeout: 5000 }, async (t) => {
  const thirdRound = Promise.withResolvers();
  const calls = [];
  const { runner } = createFixture(t, {
    // 让第七条请求等待取消，确保前两轮已经取样完毕。
    fetchHandler: (url, init) => {
      calls.push(JSON.parse(init.body).input);
      if (calls.length === 7) {
        thirdRound.resolve();
        return hangingFetch(url, init);
      }
      return jsonDoneResponse();
    },
  });
  const { runId, settled } = await runUntilSettled(runner, { config: { parallel: false, rounds: 3 } });
  await thirdRound.promise;
  runner.cancel(runId);
  assert.equal((await settled).status, "cancelled");

  const finished = Promise.withResolvers();
  runner.onSettled(finished.resolve);
  runner.resume(runId);
  const run = await finished.promise;
  assert.deepEqual(calls.slice(7), run.rounds[2].challenges.map((challenge) => challenge.prompt));
  assert.deepEqual(run.rounds.map((round) => round.verdict?.verdict), ["match", "match", "match"]);
  assert.equal(run.analysis.agreement, 1);
});

test("网关模式下每次重试使用独立会话并完整计入账本花费", { timeout: 5000 }, async (t) => {
  const sessions = [];
  const ledger = [];
  const { runner, store } = createFixture(t, {
    viaGateway: true,
    fetchHandler: async (_url, init) => {
      const session = new Headers(init.headers).get("X-Magpie-Session");
      assert.ok(session);
      assert.ok(!sessions.includes(session), "each attempt including retry must get a distinct session");
      sessions.push(session);
      if (sessions.length === 1) {
        ledger.push({ session, priced: true, cost: 0.001 });
        return new Response("bad gateway", { status: 502 });
      }
      ledger.push({ session, priced: true, cost: 0.002 });
      return jsonDoneResponse();
    },
    usageFetch: async () => Response.json({ rows: ledger, total: ledger.length }),
  });

  const { settled } = await runUntilSettled(runner, { challenges: [CHALLENGES[0]] });
  const run = await settled;

  assert.equal(sessions.length, 2);
  assert.equal(run.rounds[0].samples[0].state, "done");
  assert.equal(run.rounds[0].samples[0].retries, 1);
  assert.deepEqual(store.row(run.id).cost, { usd: 0.003, partial: false });
  assert.deepEqual(store.getRun(run.id).cost, { usd: 0.003, partial: false });
});

test("串行模式与多轮检测下网络重试互不干扰", { timeout: 5000 }, async (t) => {
  let inFlight = 0;
  let maxInFlight = 0;
  let round2Slot1Calls = 0;
  const { runner } = createFixture(t, {
    fetchHandler: async (_url, init) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 5));
        const body = JSON.parse(init.body);
        const prompt = String(body?.input || "");
        if (prompt.includes("round-2") && prompt.includes("p2")) {
          round2Slot1Calls++;
          if (round2Slot1Calls === 1) throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        }
        return jsonDoneResponse();
      } finally {
        inFlight--;
      }
    },
  });

  const settled = new Promise((resolve) => {
    const off = runner.onSettled((run) => {
      off();
      resolve(run);
    });
  });
  await runner.createRuns({
    targets: [{ providerId: "relay", model: "model" }],
    config: { rounds: 2, api: "responses", client: "standard", stream: false, parallel: false, autoVerify: true },
  });
  const run = await settled;

  assert.equal(maxInFlight, 1);
  assert.equal(round2Slot1Calls, 2);
  assert.equal(run.rounds.length, 2);
  assert.ok(run.rounds[0].samples.every((s) => s.state === "done" && s.retries === undefined));
  assert.equal(run.rounds[1].samples[1].state, "done");
  assert.equal(run.rounds[1].samples[1].retries, 1);
});

test("协议自动回退（apiFallback）不受网络重试影响", { timeout: 5000 }, async (t) => {
  const responsesCalls = [0, 0, 0];
  const chatCalls = [0, 0, 0];
  const { runner } = createFixture(t, {
    viaGateway: false,
    endpoints: { responses: "http://127.0.0.1:1/v1", chat_completions: "http://127.0.0.1:1/v1" },
    apis: ["responses", "chat_completions"],
    fetchHandler: async (url, init) => {
      const slot = slotIndexFromBody(JSON.parse(init.body));
      if (url.endsWith("/responses")) {
        responsesCalls[slot]++;
        return new Response("unsupported endpoint: /v1/responses", { status: 404 });
      }
      chatCalls[slot]++;
      return Response.json({
        id: "chat_ok",
        model: "model",
        choices: [{ message: { content: NUMBERS }, finish_reason: "stop" }],
      });
    },
  });

  const { settled } = await runUntilSettled(runner, { config: { api: "auto" } });
  const run = await settled;

  assert.deepEqual(responsesCalls, [1, 1, 1]);
  assert.deepEqual(chatCalls, [1, 1, 1]);
  assert.deepEqual(run.apiFallback, { from: "responses", to: "chat_completions", client: "standard" });
  assert.ok(run.rounds[0].samples.every((s) => s.state === "done" && s.retries === undefined));
});
