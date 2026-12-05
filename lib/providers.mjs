// 供应商：从 magpie 的配置同步、手动供应商的增改，以及“发请求时到哪里、用哪把密钥”。
// 约定：密钥明文只在 resolveTarget() 的返回值里出现，绝不进 state.json、响应、事件、日志。
// magpie 来源的供应商不复制密钥：每次发请求现读 <configDir>/providers.json。

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { newestFamilyModels } from "./model-family.mjs";
import { APIS } from "./presets.mjs";
import { newId } from "./store.mjs";

export const DEFAULT_GATEWAY = "127.0.0.1:3425";
export const GROUP_PREFIX = "group/";
const AUTO_PREFIX = "auto/";
const REGEXP_PREFIX = "re:";
const FREE_PREFIX = "free:";
// auto 时的先后：Messages → Responses → Chat → Gemini。
export const API_ORDER = ["messages", "responses", "chat_completions", "gemini"];

const MAGPIE_FIELDS = { chat: "chat_completions", responses: "responses", anthropic: "messages", gemini: "gemini" };
const PLUGIN_NPM = {
  "@ai-sdk/anthropic": "messages",
  "@ai-sdk/openai": "responses",
  "@ai-sdk/openai-compatible": "chat_completions",
  "@ai-sdk/google": "gemini",
};
const NATIVE = { "/v1/chat/completions": "chat_completions", "/v1/responses": "responses", "/v1/messages": "messages" };
const nativeApi = (path) => NATIVE[path] || (/^\/v1beta(?:\/|$)/.test(path) ? "gemini" : "");
const SUFFIX = { chat_completions: "/chat/completions", responses: "/responses", messages: "/messages" };
const SENSITIVE_HEADER = /auth|key|token|secret|cookie|credential|passw|session/i;
const MEMBER_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => new HttpError(status, message);

// 'sk-…a1b2'：前 3 后 4；不足 12 个字符的只露最后 2 个。
export function maskKey(key) {
  const text = String(key ?? "");
  if (!text) return "";
  if (text.length < 12) return `…${text.slice(-2)}`;
  return `${text.slice(0, 3)}…${text.slice(-4)}`;
}

// 密钥的稳定编号：值的 SHA-256 前 10 位。重新同步后编号不变，也不用存密钥。
export function keyId(key) {
  return createHash("sha256").update(String(key)).digest("hex").slice(0, 10);
}

const isHttpUrl = (value) => {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
};

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === "string" && item) : []);

const samePath = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

function defaultMagpieConfigDir() {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && isAbsolute(xdg)) return join(xdg, "magpie");
  return join(os.homedir(), ".config", "magpie");
}

// magpie 缓存目录：便携版在 <configDir>/cache；安装版在 $XDG_CACHE_HOME/magpie 或 ~/.cache/magpie。
// 只有在 configDir 是默认配置目录（或自带 cache 目录）时才读，避免测试临时目录串读宿主缓存。
function magpieCacheDir(configDir, givenCacheDir) {
  if (givenCacheDir) return resolve(String(givenCacheDir));
  const portable = join(configDir, "cache");
  if (existsSync(portable)) return portable;
  if (samePath(resolve(configDir), resolve(defaultMagpieConfigDir()))) {
    const xdg = process.env.XDG_CACHE_HOME;
    return xdg && isAbsolute(xdg) ? join(xdg, "magpie") : join(os.homedir(), ".cache", "magpie");
  }
  return null;
}

// 读取 magpie 本地缓存的供应商模型表（<cacheDir>/models/<id>.json），不含任何密钥。
// 用于在供应商开启「只通过路由分组使用」（unlisted）且未手选模型时，补全被 /v1/models 隐藏的模型列表。
function readCachedModels(cacheDir, providerId) {
  if (!cacheDir || !providerId || /[\\/]|\.\./.test(providerId)) return [];
  const file = readJson(join(cacheDir, "models", `${providerId}.json`), null);
  const items = Array.isArray(file?.models) ? file.models : [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (item.Draws === true || item.draws === true) continue;
    if (item.Films === true || item.films === true) continue;
    if (item.Decides === true || item.decides === true) continue;
    const serves = typeof item.Serves === "string" ? item.Serves : typeof item.serves === "string" ? item.serves : "";
    if (serves) continue;
    const id = typeof item.ID === "string" && item.ID ? item.ID : typeof item.id === "string" && item.id ? item.id : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof item.Name === "string" && item.Name ? item.Name : typeof item.name === "string" && item.name ? item.name : "";
    const rawApis = strings(item.APIs ?? item.apis);
    const apis = [...new Set(rawApis.map((field) => MAGPIE_FIELDS[field] || (APIS.includes(field) ? field : "")).filter(Boolean))];
    const efforts = strings(item.Efforts ?? item.efforts);
    const tiers = strings(item.Tiers ?? item.tiers);
    const model = { id, apis, efforts, tiers };
    if (name && name !== id) model.name = name;
    if (item.Free === true || item.free === true) model.free = true;
    const released = item.Released ?? item.released;
    if (typeof released === "string" && released) model.released = released;
    out.push(model);
  }
  return out;
}

// gateway.json 的 addr → 'host:port'。监听在通配地址时改用回环。
export function gatewayAddr(configDir) {
  const raw = readJson(join(configDir, "gateway.json"), null);
  let addr = typeof raw?.addr === "string" ? raw.addr.trim() : "";
  addr = addr.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  if (!/^[A-Za-z0-9.\-[\]:]+:\d{1,5}$/.test(addr)) return DEFAULT_GATEWAY;
  return addr.replace(/^0\.0\.0\.0:/, "127.0.0.1:").replace(/^\[::\]:/, "[::1]:");
}
export const gatewayBase = (configDir) => `http://${gatewayAddr(configDir)}/v1`;
export const gatewayGeminiBase = (configDir) => `http://${gatewayAddr(configDir)}/v1beta`;
export const useGatewayRoute = (provider, viaGateway = false) =>
  Boolean(provider) && (provider.kind === "gateway" || (provider.source === "magpie" && viaGateway === true));

function readMagpie(configDir) {
  const file = readJson(join(configDir, "providers.json"), null);
  const providers = Array.isArray(file?.providers) ? file.providers.filter((p) => p && typeof p.id === "string" && p.id) : [];
  const plugin = readJson(join(configDir, "plugin-providers.json"), null);
  return {
    providers,
    order: strings(file?.order),
    deleted: new Set(strings(file?.deleted)),
    plugins: Array.isArray(plugin) ? plugin.filter((p) => p && typeof p.id === "string" && p.id) : [],
    groups: Array.isArray(file?.groups) ? file.groups.filter((g) => g && typeof g === "object" && typeof g.id === "string" && g.id) : [],
  };
}

// 一个 magpie 供应商的全部密钥（含明文，只在本模块内用）：顶层 key，然后 keys[]。
function magpieKeys(raw) {
  const out = [];
  const seen = new Set();
  const add = (name, key, off) => {
    if (typeof key !== "string" || !key) return;
    const id = keyId(key);
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ id, name, key, off: Boolean(off) });
  };
  add(typeof raw.keyName === "string" && raw.keyName ? raw.keyName : "默认", raw.key, false);
  (Array.isArray(raw.keys) ? raw.keys : []).forEach((item, index) => {
    if (item && typeof item === "object") add(typeof item.name === "string" && item.name ? item.name : `密钥 ${index + 1}`, item.key, item.off);
  });
  return out;
}

const publicKeys = (keys) => keys.map(({ id, name, key, off }) => ({ id, name, hint: maskKey(key), off }));

// 请求头里可能夹着凭据（自定义鉴权头）：这类值只给界面看掩码。
export function maskHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return out;
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== "string" || !name) continue;
    out[name] = SENSITIVE_HEADER.test(name) ? maskKey(value) : value;
  }
  return out;
}

function magpieEndpoints(raw) {
  const endpoints = {};
  for (const [field, api] of Object.entries(MAGPIE_FIELDS)) {
    if (isHttpUrl(raw[field])) endpoints[api] = raw[field].trim();
  }
  return endpoints;
}

const endpointApis = (provider) => APIS.filter((api) => provider.endpoints?.[api]);

function missingProtocol(provider, api) {
  return Object.assign(fail(400, `provider ${provider.name || provider.id} has no ${api} endpoint`), {
    protocolIssue: { stage: "configuration", api, available: endpointApis(provider) },
  });
}

// 网关的 /v1/models → { models: Map<供应商 id, 模型[]>, groupIds: Set<路由分组 id> }；连不上返回 null。
// id 以 group/ 或 auto/ 开头的是路由分组（手动分组 / magpie 自动聚合分组），不是哪个供应商的模型：
// 它们的 owned_by 只是分组里第一个成员的供应商。这类条目不进任何供应商的模型表，也不会凭空造出一个供应商。
export async function fetchGatewayModels(addr, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(`http://${addr}/v1/models`, { signal: AbortSignal.timeout(6000), redirect: "error" });
    if (!response.ok) return null;
    const body = await response.json();
    if (!Array.isArray(body?.data)) return null;
    const groups = new Map();
    const groupIds = new Set();
    for (const item of body.data) {
      if (!item || typeof item.id !== "string") continue;
      if (item.id.startsWith(GROUP_PREFIX)) {
        if (item.id.length > GROUP_PREFIX.length) groupIds.add(item.id.slice(GROUP_PREFIX.length));
        continue;
      }
      if (item.id.startsWith(AUTO_PREFIX)) continue;
      const slash = item.id.indexOf("/");
      const owner = typeof item.owned_by === "string" && item.owned_by ? item.owned_by : slash > 0 ? item.id.slice(0, slash) : "";
      if (!owner) continue;
      const id = item.id.startsWith(`${owner}/`) ? item.id.slice(owner.length + 1) : item.id;
      if (!id) continue;
      const model = {
        id,
        apis: [...new Set(strings(item.native_endpoints).map(nativeApi).filter(Boolean))],
        efforts: strings(item.reasoning_levels),
        tiers: strings(item.service_tiers),
      };
      if (typeof item.display_name === "string" && item.display_name) model.name = item.display_name;
      if (item.free === true) model.free = true;
      if (!groups.has(owner)) groups.set(owner, []);
      groups.get(owner).push(model);
    }
    return { models: groups, groupIds };
  } catch {
    return null;
  }
}

const stripKey = (ref) => {
  const hash = ref.lastIndexOf("#");
  if (hash <= 0) return ref;
  const suffix = ref.slice(hash + 1).trim();
  if (!suffix || suffix.includes("/")) return ref;
  return ref.slice(0, hash);
};

// 解析路由分组成员写法：<供应商 id>/<模型>[:<推理强度>][#<密钥编号>]。
// 推理强度后缀（如 :high、:low+high）只有在整个模型 id 不是供应商自带模型名时才剥掉（同 magpie groupeffort.go）。
export function parseMemberRef(ref, knownModelIds = null) {
  const raw = typeof ref === "string" ? ref : "";
  const withoutKey = stripKey(raw);
  const keyId = withoutKey.length < raw.length ? raw.slice(withoutKey.length + 1).trim() : "";
  const slash = withoutKey.indexOf("/");
  const providerId = slash > 0 ? withoutKey.slice(0, slash) : "";
  const rawModel = slash > 0 ? withoutKey.slice(slash + 1) : withoutKey;
  const isGroup = withoutKey.startsWith(GROUP_PREFIX) || withoutKey.startsWith(AUTO_PREFIX);
  let model = rawModel;
  let effort = "";
  if (!isGroup) {
    const colon = rawModel.lastIndexOf(":");
    if (colon > 0) {
      const suffix = rawModel.slice(colon + 1);
      const parts = suffix.toLowerCase().split("+");
      if (parts.length && parts.every((part) => MEMBER_EFFORTS.has(part)) && !(knownModelIds?.has(rawModel))) {
        model = rawModel.slice(0, colon);
        effort = suffix.toLowerCase();
      }
    }
  }
  return { withoutKey, providerId, model, rawModel, effort, keyId, isGroup };
}

const isGroupPattern = (value) => {
  const text = typeof value === "string" ? value.trim() : "";
  return Boolean(text) && (text.startsWith(FREE_PREFIX) || text.startsWith(REGEXP_PREFIX) || text.includes("*"));
};

function compilePattern(pattern) {
  let raw = String(pattern || "").trim();
  if (raw.startsWith("magpie/")) raw = raw.slice("magpie/".length);
  if (raw.startsWith(REGEXP_PREFIX)) {
    let source = raw.slice(REGEXP_PREFIX.length);
    if (!source.trim()) return null;
    // magpie 正则默认不区分大小写；以 (?-i) 开头表示区分大小写。
    let flags = "i";
    if (source.startsWith("(?-i)")) {
      source = source.slice(5);
      flags = "";
    } else if (source.startsWith("(?i)")) {
      source = source.slice(4);
      flags = "i";
    }
    try {
      const regex = new RegExp(`^(?:${source})$`, flags);
      return (id) => regex.test(id);
    } catch {
      return null;
    }
  }
  const escaped = raw.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  const regex = new RegExp(`^${escaped}$`, "i");
  return (id) => regex.test(id);
}

// 编译一条路由分组的模式匹配规则（同 magpie groupmatch.go）：
// 支持 glob（含 *）、正则（re:...）、以及免费过滤（free:...）。
export function compileGroupRule(pattern) {
  let raw = typeof pattern === "string" ? pattern.trim() : "";
  if (raw.startsWith("magpie/")) raw = raw.slice("magpie/".length);
  if (!raw) return null;
  let free = false;
  if (raw.startsWith(FREE_PREFIX)) {
    free = true;
    raw = raw.slice(FREE_PREFIX.length).trim();
    if (raw.startsWith("magpie/")) raw = raw.slice("magpie/".length);
    if (!raw || raw.startsWith(FREE_PREFIX)) return null;
  }
  const matchId = compilePattern(raw);
  if (!matchId) return null;
  return {
    free,
    matches: (entry) => (!free || Boolean(entry?.free)) && matchId(entry.id),
  };
}

// 按 magpie 的 placed 顺序排成员：placed 里点名的在前，新增匹配到的跟在后面，已不在成员里的丢掉。
function placedIn(members, placed) {
  const order = strings(placed);
  if (!order.length) return members;
  const remaining = new Set(members);
  const out = [];
  for (const ref of order) {
    if (remaining.has(ref)) {
      out.push(ref);
      remaining.delete(ref);
    }
  }
  for (const ref of members) {
    if (remaining.has(ref)) {
      out.push(ref);
      remaining.delete(ref);
    }
  }
  return out;
}

// 收集未隐藏路由分组里显式引用的原始成员条目（按供应商 id 分组），以及全部模式匹配规则：
// 当供应商开启「只通过路由分组使用」（unlisted）或路由分组开启 unlists 时，
// /v1/models 会隐藏这些模型，但 magpie 网关仍允许指名 <provider>/<model> 直调。
function collectGroupMeta(rawGroups) {
  const refsByProvider = new Map();
  const rules = [];
  for (const raw of Array.isArray(rawGroups) ? rawGroups : []) {
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id || raw.hidden === true) continue;
    for (const pattern of strings(raw.match)) {
      const compiled = compileGroupRule(pattern);
      if (compiled) rules.push(compiled);
    }
    for (const ref of strings(raw.members)) {
      if (isGroupPattern(ref)) {
        const compiled = compileGroupRule(ref);
        if (compiled) rules.push(compiled);
        continue;
      }
      const parsed = parseMemberRef(ref);
      if (parsed.isGroup || !parsed.providerId || !parsed.model) continue;
      if (!refsByProvider.has(parsed.providerId)) refsByProvider.set(parsed.providerId, []);
      refsByProvider.get(parsed.providerId).push(ref);
    }
  }
  return { refsByProvider, rules };
}

// providers.json 的 groups → 路由分组（只有数据，不含任何密钥）。
// 成员来源：显式列出的 members + 模式匹配 match（glob / re: / free:）命中的模型，按 placed 排序。
// 成员写法：<供应商 id>/<模型>[:<推理强度>]，后面可以跟 #<密钥编号>；密钥编号就是密钥值 SHA-256 的前 10 位，和 provider.keys[].id 是同一套。
// 分组的 disabled 为 true 或 off 为布尔值 true 时表示整个分组停用；off 为数组时列的是分组内被停用的成员（带不带 #密钥编号 都算匹配）。
// 只收没有隐藏、且成员非空的分组（magpie 自动生成的 auto-… 分组是隐藏的、没有成员），顺序同文件。
// hiddenProviders：在 magpie 里停用、因而不列出的供应商 [{ id, name }]。分组照样列出，成员标上 providerOff，界面好解释。
export function buildGroups(rawGroups, providers, gatewayGroupIds, hiddenProviders = []) {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const stoppedById = new Map((hiddenProviders || []).map((entry) => [entry.id, entry]));
  const catalogEntries = [];
  for (const provider of providers) {
    if (provider.source !== "magpie" || provider.off || provider.noModels) continue;
    const patternIds = Array.isArray(provider.groupPatternModels) ? new Set(provider.groupPatternModels) : null;
    for (const model of provider.models || []) {
      if (!model?.id || (patternIds && !patternIds.has(model.id))) continue;
      catalogEntries.push({ id: `${provider.id}/${model.id}`, free: Boolean(model.free) });
    }
  }
  const out = [];
  for (const raw of Array.isArray(rawGroups) ? rawGroups : []) {
    if (!raw || typeof raw.id !== "string" || !raw.id || raw.hidden === true) continue;
    const namedRefs = [];
    const patterns = [...strings(raw.match)];
    for (const ref of strings(raw.members)) {
      if (isGroupPattern(ref)) patterns.push(ref);
      else namedRefs.push(ref);
    }
    const rules = patterns.map(compileGroupRule).filter(Boolean);
    const matchedRefs = [];
    if (rules.length) {
      const namedBare = new Set();
      for (const ref of namedRefs) {
        const prelim = parseMemberRef(ref);
        const provider = byId.get(prelim.providerId);
        const knownIds = provider?.models?.length ? new Set(provider.models.map((item) => item.id)) : null;
        const parsed = knownIds ? parseMemberRef(ref, knownIds) : prelim;
        if (!parsed.isGroup && parsed.providerId && parsed.model) namedBare.add(`${parsed.providerId}/${parsed.model}`);
      }
      const seenMatched = new Set();
      for (const entry of catalogEntries) {
        if (namedBare.has(entry.id) || seenMatched.has(entry.id)) continue;
        if (rules.some((rule) => rule.matches(entry))) {
          seenMatched.add(entry.id);
          matchedRefs.push(entry.id);
        }
      }
    }
    const matchedSet = new Set(matchedRefs);
    const refs = placedIn([...namedRefs, ...matchedRefs], raw.placed);
    if (!refs.length) continue;
    const offList = Array.isArray(raw.off) ? strings(raw.off) : [];
    const offExact = new Set(offList);
    const offBare = new Set(offList.map(stripKey));
    const members = refs.map((ref) => {
      const prelim = parseMemberRef(ref);
      const provider = byId.get(prelim.providerId) || null;
      const knownIds = provider?.models?.length ? new Set(provider.models.map((item) => item.id)) : null;
      const parsed = knownIds ? parseMemberRef(ref, knownIds) : prelim;
      const stopped = provider ? null : stoppedById.get(parsed.providerId) || null;
      const key = parsed.keyId && provider ? provider.keys?.find((item) => item.id === parsed.keyId) : null;
      // magpie 允许直接指名 <provider>/<model> 转发（即便开启了 Provider.Unlisted / Group.Unlists 或未在 raw.models 中勾选），
      // 只要供应商未停用且未设为 noModels（全不选）即可检测。
      const known = Boolean(provider) && !provider.noModels && Boolean(parsed.model)
        && (provider.source === "magpie" || !provider.models?.length || provider.models.some((item) => item.id === parsed.model));
      return {
        ref,
        providerId: parsed.providerId,
        providerName: provider ? provider.name : stopped ? stopped.name : null,
        model: parsed.model,
        ...(parsed.effort ? { effort: parsed.effort } : {}),
        ...(matchedSet.has(ref) ? { matched: true } : {}),
        keyId: parsed.keyId || null,
        keyHint: key?.hint ?? null,
        off: offExact.has(ref) || offBare.has(parsed.withoutKey),
        known,
        providerOff: Boolean(stopped),
      };
    });
    out.push({
      id: raw.id,
      name: typeof raw.name === "string" && raw.name ? raw.name : raw.id,
      model: `${GROUP_PREFIX}${raw.id}`,
      routing: typeof raw.routing === "string" && raw.routing ? raw.routing : null,
      off: raw.off === true || raw.disabled === true,
      ...(raw.unlists === true ? { unlists: true } : {}),
      ...(patterns.length ? { match: patterns } : {}),
      inGateway: Boolean(gatewayGroupIds?.has(raw.id)),
      members,
    });
  }
  return out;
}

function buildMagpieProviders({ files, gateway, addr, now, cacheDir }) {
  const base = `http://${addr}/v1`;
  const gatewayEndpoints = { chat_completions: base, responses: base, messages: base, gemini: `http://${addr}/v1beta` };
  const out = [];
  const seen = new Set();
  const { refsByProvider: groupRefs, rules: groupRules } = collectGroupMeta(files.groups);

  const majorityApi = (models, allowed) => {
    const count = {};
    for (const model of models) {
      for (const api of model.apis) {
        if (!allowed || allowed.includes(api)) count[api] = (count[api] || 0) + 1;
      }
    }
    const pool = allowed?.length ? API_ORDER.filter((api) => allowed.includes(api)) : API_ORDER;
    return pool.slice().sort((a, b) => (count[b] || 0) - (count[a] || 0))[0] || "";
  };

  // plugin-providers.json 里的显示名和模型表（订阅 / 插件供应商在 providers.json 里往往只有一个没名字的占位条目）。
  const pluginModelApis = (model) => {
    const listed = strings(model.APIs ?? model.apis)
      .map((field) => MAGPIE_FIELDS[field] || (APIS.includes(field) ? field : ""))
      .filter(Boolean);
    if (listed.length) return [...new Set(listed)];
    const npm = typeof model.api?.npm === "string" ? PLUGIN_NPM[model.api.npm] : "";
    return npm ? [npm] : [];
  };
  const plugins = new Map();
  for (const raw of files.plugins) {
    if (plugins.has(raw.id)) continue;
    plugins.set(raw.id, {
      name: typeof raw.name === "string" && raw.name ? raw.name : "",
      signedIn: raw.signedIn,
      models: (Array.isArray(raw.models) ? raw.models : [])
        .filter((model) => model && typeof model.id === "string" && model.id)
        .map((model) => ({
          id: model.id,
          ...(typeof model.name === "string" && model.name ? { name: model.name } : {}),
          ...(model.free === true || model.Free === true ? { free: true } : {}),
          released: model.Released ?? model.released,
          apis: pluginModelApis(model),
          efforts: strings(model.Efforts ?? model.efforts),
          tiers: strings(model.Tiers ?? model.tiers),
        })),
    });
  }
  // 在 magpie 里停用、隐藏/移除或未登录的供应商（providers.json 的 off/hidden/forgot，plugin-providers.json 的 off/disabled，
  // 或无直连密钥且未登录的插件占位项）一律不列出来，不管它有没有密钥和模型；重新启用或登录后下一次同步就回来。
  // 这里记下 id 和名字：定时任务、分组成员引用到它时好说明原因。
  const hidden = new Map();
  const pluginOff = new Set(files.plugins.filter((raw) => raw.off === true || raw.disabled === true).map((raw) => raw.id));

  for (const raw of files.providers) {
    if (seen.has(raw.id) || files.deleted.has(raw.id)) continue;
    seen.add(raw.id);
    const plugin = plugins.get(raw.id);
    const keys = magpieKeys(raw);
    const endpoints = magpieEndpoints(raw);
    const delisted = new Set(strings(raw.delisted));
    const listed = gateway?.get(raw.id)?.filter((model) => !delisted.has(model.id));
    const direct = keys.length > 0 && Object.keys(endpoints).length > 0;
    const isRemoved = raw.hidden === true || raw.forgot === true;
    const isUnsignedPlugin = !direct && plugin?.signedIn === false && !listed?.length;
    const isHidden = Boolean(raw.off) || isRemoved || pluginOff.has(raw.id) || isUnsignedPlugin;
    const unlisted = raw.unlisted === true;
    const noModels = raw.noModels === true;
    const provider = {
      id: raw.id,
      name: (typeof raw.name === "string" && raw.name) || plugin?.name || raw.id,
      source: "magpie",
      magpieId: raw.id,
      kind: direct ? "key" : "gateway",
      endpoints: direct ? endpoints : { ...gatewayEndpoints },
      defaultApi: "",
      keys: direct ? publicKeys(keys) : [],
      models: [],
      off: Boolean(raw.off),
      ...(unlisted ? { unlisted: true } : {}),
      ...(noModels ? { noModels: true } : {}),
      syncedAt: now,
    };
    const mine = endpointApis(provider);
    if (!noModels && !isHidden) {
      const cached = raw.listOff === true ? [] : readCachedModels(cacheDir, raw.id).filter((model) => !delisted.has(model.id));
      const pluginModels = (plugins.get(raw.id)?.models ?? []).filter((model) => !delisted.has(model.id));
      const meta = new Map();
      for (const model of [...pluginModels, ...cached]) {
        if (!meta.has(model.id)) meta.set(model.id, model);
      }
      const byId = new Map();
      const normalizeModel = (model) => {
        const rawApis = strings(model.apis);
        const apis = (rawApis.length ? rawApis : strings(meta.get(model.id)?.apis)).filter((api) => mine.includes(api));
        const free = model.free === true || meta.get(model.id)?.free === true;
        const normalized = {
          ...model,
          apis: direct ? (apis.length ? apis : mine) : apis,
          efforts: strings(model.efforts),
          tiers: strings(model.tiers),
        };
        if (free) normalized.free = true;
        return normalized;
      };
      const addModel = (entry) => {
        if (!entry?.id || byId.has(entry.id)) return;
        byId.set(entry.id, normalizeModel(entry));
      };
      const addId = (id) => {
        if (!id || byId.has(id)) return;
        addModel(meta.get(id) || { id, apis: direct ? mine : [], efforts: [], tiers: [] });
      };

      // 1. 优先用网关 /v1/models 返回的模型（元数据最全）。
      if (listed?.length) {
        for (const model of listed) addModel(model);
      }
      // 2. 合并 providers.json 中显式勾选的模型（补全被 Provider.Unlisted 或 Group.Unlists 隐藏的模型）。
      const configuredModels = strings(raw.models);
      const picked = configuredModels.filter((item) => !delisted.has(item));
      for (const id of picked) addId(id);
      if (raw.bestInFamily === true && !configuredModels.length) {
        // 「仅最新」供应商可能不在网关列表里。先从完整缓存按家族筛选，再让分组匹配；
        // 其他分组显式点名或单测手动拉取的旧模型仍可检测，但不能加入通配结果。
        const available = (cached.length ? cached : pluginModels)
          .filter((model) => !direct || !model.apis.length || model.apis.some((api) => mine.includes(api)));
        const exposed = newestFamilyModels(available).slice(0, 24);
        provider.groupPatternModels = newestFamilyModels([...exposed, ...(listed || [])]).map((model) => model.id);
      }
      // 3. 网关和 providers.json 都没列出时（如开启「只通过路由分组使用」且未手选模型），从 magpie 本地模型缓存或插件模型表补全。
      if (!byId.size) {
        for (const model of cached) addModel(model);
        if (!byId.size && !direct) {
          for (const model of pluginModels) addModel(model);
        }
      } else if (!picked.length && groupRules.length) {
        // 供应商未手动缩窄 models，但部分模型被带 unlists + 模式匹配的分组从 /v1/models 藏掉时，从缓存/插件模型表补回命中模式的模型。
        for (const model of [...cached, ...pluginModels]) {
          if (byId.has(model.id)) continue;
          const entry = { id: `${raw.id}/${model.id}`, free: Boolean(model.free) };
          if (groupRules.some((rule) => rule.matches(entry))) addModel(model);
        }
      }
      // 4. 补全路由分组中显式引用到的模型，确保通过分组可一键展开检测且单测列表可见。
      const knownIds = new Set([...byId.keys(), ...meta.keys()]);
      for (const ref of groupRefs.get(raw.id) || []) {
        const parsed = parseMemberRef(ref, knownIds);
        if (parsed.model) addId(parsed.model);
      }

      provider.models = [...byId.values()];
    }
    if (isHidden) hidden.set(provider.id, provider.name);
    const wanted = MAGPIE_FIELDS[raw.baseAPI];
    provider.defaultApi = wanted && mine.includes(wanted) ? wanted : direct ? (mine.length === 1 ? mine[0] : mine.includes("chat_completions") ? "chat_completions" : mine[0]) : majorityApi(provider.models, mine);
    const headers = maskHeaders(raw.headers);
    if (Object.keys(headers).length) provider.headers = headers;
    if (typeof raw.icon === "string" && raw.icon && raw.icon.length <= 20000) provider.icon = raw.icon;
    out.push(provider);
  }

  // 订阅 / 插件供应商：没有可直连的密钥，只能走网关。
  const viaGateway = (id, name, fallbackModels) => {
    if (seen.has(id)) return;
    seen.add(id);
    const mine = Object.keys(gatewayEndpoints);
    const listed = gateway?.get(id);
    const cached = readCachedModels(cacheDir, id);
    const meta = new Map();
    for (const model of [...(fallbackModels || []), ...cached]) {
      if (model?.id && !meta.has(model.id)) meta.set(model.id, model);
    }
    const byId = new Map();
    const addModel = (model) => {
      if (!model?.id || byId.has(model.id)) return;
      const rawApis = strings(model.apis);
      const free = model.free === true || meta.get(model.id)?.free === true;
      const entry = {
        ...model,
        apis: (rawApis.length ? rawApis : strings(meta.get(model.id)?.apis)).filter((api) => mine.includes(api)),
        efforts: strings(model.efforts),
        tiers: strings(model.tiers),
      };
      if (free) entry.free = true;
      byId.set(model.id, entry);
    };
    const baseModels = listed?.length ? listed : fallbackModels?.length ? fallbackModels : cached;
    for (const model of baseModels) addModel(model);
    if (groupRules.length) {
      for (const model of [...cached, ...(fallbackModels || [])]) {
        if (!model?.id || byId.has(model.id)) continue;
        const entry = { id: `${id}/${model.id}`, free: Boolean(model.free) };
        if (groupRules.some((rule) => rule.matches(entry))) addModel(model);
      }
    }
    const knownIds = new Set([...byId.keys(), ...meta.keys()]);
    for (const ref of groupRefs.get(id) || []) {
      const parsed = parseMemberRef(ref, knownIds);
      if (parsed.model) addModel(meta.get(parsed.model) || { id: parsed.model, apis: [], efforts: [], tiers: [] });
    }
    const models = [...byId.values()];
    out.push({
      id,
      name,
      source: "magpie",
      magpieId: id,
      kind: "gateway",
      endpoints: { ...gatewayEndpoints },
      defaultApi: majorityApi(models, mine),
      keys: [],
      models,
      off: false,
      syncedAt: now,
    });
  };
  // 显示名用 plugin-providers.json 的 name（如 Devin）；没有名字才退回 id。
  for (const [id, plugin] of plugins) {
    if (seen.has(id)) continue;
    if (pluginOff.has(id)) {
      seen.add(id);
      hidden.set(id, plugin.name || id);
      continue;
    }
    // 未登录的插件供应商槽位不在 magpie 供应商页展示；除非网关 /v1/models 实际列出了它的模型（如免登录插件），否则跳过。
    if (plugin.signedIn === false && !gateway?.get(id)?.length) {
      seen.add(id);
      continue;
    }
    viaGateway(id, plugin.name || id, plugin.models);
  }
  // 网关里有、两个文件里都没有的供应商也能测，照样列出来。
  if (gateway) {
    for (const [owner] of gateway) if (!files.deleted.has(owner)) viaGateway(owner, owner, []);
  }

  // order 里列出的排前面，其余保持原来的先后。
  const rank = new Map(files.order.map((id, index) => [id, index]));
  const providers = out
    .filter((provider) => !hidden.has(provider.id))
    .map((provider, index) => ({ provider, index }))
    .sort((a, b) => (rank.get(a.provider.id) ?? 1e9) - (rank.get(b.provider.id) ?? 1e9) || a.index - b.index)
    .map((entry) => entry.provider);
  return { providers, hidden: [...hidden].map(([id, name]) => ({ id, name })) };
}

const comparable = (provider) => JSON.stringify({ ...provider, syncedAt: undefined });

// 同步：重建全部 magpie 来源的供应商，手动的原样保留。
export async function syncProviders({ configDir, cacheDir: givenCacheDir, state, fetch: fetchImpl = fetch, now = Date.now() }) {
  const addr = gatewayAddr(configDir);
  const files = readMagpie(configDir);
  const cacheDir = magpieCacheDir(configDir, givenCacheDir);
  const listing = await fetchGatewayModels(addr, fetchImpl);
  const gateway = listing ? listing.models : null;
  const manual = state.providers.filter((provider) => provider.source === "manual");
  const manualIds = new Set(manual.map((provider) => provider.id));
  const built = buildMagpieProviders({ files, gateway, addr, now, cacheDir });
  const fresh = built.providers.filter((provider) => !manualIds.has(provider.id));

  const before = new Map(state.providers.filter((provider) => provider.source !== "manual").map((provider) => [provider.id, provider]));
  const rawById = new Map(files.providers.map((item) => [item.id, item]));
  let added = 0;
  let updated = 0;
  for (const provider of fresh) {
    const old = before.get(provider.id);
    // 仅分组（unlisted）的直连供应商如果用户手动从上游拉取过模型，在同步时保留这些模型（排除 delisted）。
    if (old?.pulledModels?.length && provider.kind === "key" && provider.unlisted && !provider.noModels) {
      const delisted = new Set(strings(rawById.get(provider.id)?.delisted));
      const kept = old.pulledModels.filter((id) => !delisted.has(id));
      if (kept.length) {
        const have = new Set(provider.models.map((item) => item.id));
        const mine = endpointApis(provider);
        for (const id of kept) {
          if (!have.has(id)) {
            have.add(id);
            provider.models.push({ id, apis: mine, efforts: [], tiers: [] });
          }
        }
        provider.pulledModels = kept;
      }
    }
    if (!old) added++;
    else if (comparable(old) !== comparable(provider)) updated++;
    before.delete(provider.id);
  }
  const removed = before.size;
  state.providers = [...fresh, ...manual];
  state.hiddenProviders = built.hidden.filter((entry) => !manualIds.has(entry.id));
  state.groups = buildGroups(files.groups, state.providers, listing?.groupIds, state.hiddenProviders);
  return { providers: state.providers, groups: state.groups, hiddenProviders: state.hiddenProviders, added, updated, removed, changed: added + updated + removed > 0, gateway: addr, reachable: gateway !== null };
}

// 仅基于当前 state.providers 重新计算路由分组（例如拉取了新模型后刷新模式匹配成员）。
export function rebuildGroups({ configDir, state }) {
  const files = readMagpie(configDir);
  const inGateway = new Set((state.groups || []).filter((group) => group.inGateway).map((group) => group.id));
  state.groups = buildGroups(files.groups, state.providers, inGateway, state.hiddenProviders);
  return state.groups;
}

// ---- 显示顺序 ----
// state.providers 始终按“跟随 magpie”的顺序存放：providers.json 的 order 里点名的在前（按 order），
// 然后是 providers.json 里没点名的（文件顺序）、插件 / 订阅供应商（plugin-providers.json 的顺序）、只在网关里出现的
// （/v1/models 里首次出现的顺序），最后是手动添加的（按添加先后）。
// 发给界面的列表再按 providerOrder 排一遍：点名的在前，没点名的（后来新增的）跟在后面、保持上面的相对顺序；
// providerOrder 里已经不存在的 id 排序时直接忽略。
export function orderProviders(providers, providerOrder) {
  if (!Array.isArray(providerOrder)) return providers;
  const rank = new Map(providerOrder.map((id, index) => [id, index]));
  return providers
    .map((provider, index) => ({ provider, index }))
    .sort((a, b) => (rank.get(a.provider.id) ?? Infinity) - (rank.get(b.provider.id) ?? Infinity) || a.index - b.index)
    .map((entry) => entry.provider);
}

// PUT /api/providers/order 的请求体 → 要存的值。null = 跟随 magpie；数组里不认识的 id 丢掉（顺带清掉已经不存在的）。
// 在 magpie 里停用（因而没列出）的供应商的 id 也留着：它重新启用时还在原来的位置。
export function cleanProviderOrder(body, providers, hiddenProviders = []) {
  if (!body || typeof body !== "object" || Array.isArray(body) || !("order" in body)) throw fail(400, "order is required: an array of provider ids, or null to follow magpie");
  const { order } = body;
  if (order === null) return null;
  if (!Array.isArray(order)) throw fail(400, "order must be an array of provider ids, or null");
  if (order.length > 1000) throw fail(400, "order has too many entries (max 1000)");
  const seen = new Set();
  for (const id of order) {
    if (typeof id !== "string" || !id) throw fail(400, "order must contain only non-empty strings");
    if (id.length > 200) throw fail(400, "an id in order is too long (max 200 characters)");
    if (seen.has(id)) throw fail(400, `order names ${id.slice(0, 60)} more than once`);
    seen.add(id);
  }
  const known = new Set([...providers, ...(hiddenProviders || [])].map((provider) => provider.id));
  return order.filter((id) => known.has(id));
}

// ---- 路由分组的检测：逐个成员 ----
// 检测一个分组 = 直接检测它的每个成员，一个成员一次检测，用成员指定的那把密钥。跑不了的成员不算错误，记下原因跳过。
export const PROVIDER_OFF_NOTE = "供应商已在 magpie 中停用";
export const SKIP_TEXT = {
  "off-in-group": "分组内已停用",
  "provider-off": PROVIDER_OFF_NOTE,
  "provider-unknown": "供应商不存在",
  "key-unknown": "指定的密钥已不存在",
  "no-model": "供应商没有这个模型",
  "group-unknown": "分组不存在",
};
export const describeSkipped = (skipped) => skipped
  .map((item) => `${item.ref ?? (item.providerId ? `${item.providerId}/${item.model ?? "*"}` : `group/${item.groupId}`)}（${SKIP_TEXT[item.reason] || item.reason}）`)
  .join("；");

export const isHiddenProvider = (state, id) => (state.hiddenProviders || []).some((entry) => entry.id === id);

// members：只测这些成员（按 ref）；不给 = 全部。分组内停用的成员默认跳过，includeOff 时照测。
// → { targets: [{ providerId, model, keyId?, group: { id, name, ref } }], skipped: [{ groupId, ref, reason }] }，顺序同分组里的成员。
export function expandGroup(state, group, { members, includeOff = false } = {}) {
  const wanted = Array.isArray(members) ? new Set(members) : null;
  const targets = [];
  const skipped = [];
  for (const member of group.members || []) {
    if (wanted && !wanted.has(member.ref)) continue;
    const skip = (reason) => skipped.push({ groupId: group.id, ref: member.ref, reason });
    if (member.off && !includeOff) {
      skip("off-in-group");
      continue;
    }
    const provider = state.providers.find((item) => item.id === member.providerId);
    if (!provider) {
      skip(isHiddenProvider(state, member.providerId) ? "provider-off" : "provider-unknown");
      continue;
    }
    if (!member.model || provider.noModels || (provider.source !== "magpie" && provider.models?.length && !provider.models.some((item) => item.id === member.model))) {
      skip("no-model");
      continue;
    }
    // 直连的供应商：成员点名的密钥必须还在。经网关的供应商没法指定密钥（由网关挑），照测。
    let keyId;
    if (member.keyId && provider.kind === "key") {
      if (!provider.keys?.some((key) => key.id === member.keyId)) {
        skip("key-unknown");
        continue;
      }
      keyId = member.keyId;
    }
    targets.push({ providerId: provider.id, model: member.model, ...(keyId ? { keyId } : {}), group: { id: group.id, name: group.name, ref: member.ref } });
  }
  return { targets, skipped };
}

// ---- 手动供应商 ----

function cleanEndpoints(input) {
  const out = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  for (const api of APIS) {
    const value = input[api];
    if (value === undefined || value === null || value === "") continue;
    if (!isHttpUrl(value)) throw fail(400, `endpoints.${api} must be an http(s) URL`);
    out[api] = String(value).trim();
  }
  return out;
}

function cleanModels(input, apis, existing = []) {
  if (!Array.isArray(input)) throw fail(400, "models must be an array");
  const old = new Map(existing.map((model) => [model.id, model]));
  const out = [];
  const seen = new Set();
  for (const item of input) {
    const id = typeof item === "string" ? item.trim() : typeof item?.id === "string" ? item.id.trim() : "";
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    const given = typeof item === "object" && item ? item : {};
    const before = old.get(id) || {};
    const pick = (name, fallback) => (Array.isArray(given[name]) ? strings(given[name]) : before[name] ?? fallback);
    const model = { id, apis: pick("apis", apis).filter((api) => APIS.includes(api)), efforts: pick("efforts", []), tiers: pick("tiers", []) };
    const name = typeof given.name === "string" && given.name ? given.name : before.name;
    if (name) model.name = name;
    out.push(model);
    if (out.length >= 2000) break;
  }
  return out;
}

function cleanHeaders(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) throw fail(400, "headers must be an object");
  const out = {};
  for (const [name, value] of Object.entries(input)) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/.test(name)) throw fail(400, `invalid header name: ${name.slice(0, 40)}`);
    if (typeof value !== "string" || /[\r\n]/.test(value) || value.length > 8000) throw fail(400, `invalid value for header ${name}`);
    out[name] = value;
  }
  return out;
}

const HEADER_SECRETS = "__headers";

// keys 数组就是新的完整列表：带 key 的是新增或替换（带 id 则保留该编号），只带 id 的沿用原密钥。
function applyKeys(input, existingSecret) {
  if (!Array.isArray(input)) throw fail(400, "keys must be an array");
  const old = new Map(existingSecret.map((entry) => [entry.id, entry]));
  const secret = [];
  const pub = [];
  const seen = new Set();
  input.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const hasKey = typeof item.key === "string" && item.key.trim();
    const before = typeof item.id === "string" ? old.get(item.id) : undefined;
    if (!hasKey && !before) return;
    const key = hasKey ? item.key.trim() : before.key;
    if (key.length > 4000) throw fail(400, "key is too long");
    const id = before ? before.id : keyId(key);
    if (seen.has(id)) return;
    seen.add(id);
    const name = typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 80) : before?.name || `密钥 ${index + 1}`;
    secret.push({ id, name, key });
    pub.push({ id, name, hint: maskKey(key), off: Boolean(item.off) });
  });
  return { secret, pub };
}

// 请求头：界面拿到的是掩码；它把掩码原样送回来时沿用原值。
function applyHeaders(input, existingSecret) {
  const clean = cleanHeaders(input);
  const secret = {};
  for (const [name, value] of Object.entries(clean)) {
    const before = existingSecret?.[name];
    secret[name] = before !== undefined && SENSITIVE_HEADER.test(name) && value === maskKey(before) ? before : value;
  }
  return { secret, pub: maskHeaders(secret) };
}

function pickDefaultApi(wanted, endpoints) {
  const have = APIS.filter((api) => endpoints[api]);
  if (have.includes(wanted)) return wanted;
  return API_ORDER.find((api) => have.includes(api)) || "";
}

function writeProviderSecrets(store, id, keys, headers) {
  const secrets = store.readSecrets();
  if (keys) secrets[id] = keys;
  if (headers) {
    const all = secrets[HEADER_SECRETS] && typeof secrets[HEADER_SECRETS] === "object" ? secrets[HEADER_SECRETS] : {};
    if (Object.keys(headers).length) all[id] = headers;
    else delete all[id];
    if (Object.keys(all).length) secrets[HEADER_SECRETS] = all;
    else delete secrets[HEADER_SECRETS];
  }
  store.writeSecrets(secrets);
}

export function createManualProvider(store, body) {
  if (!body || typeof body !== "object") throw fail(400, "a JSON object is required");
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 120) : "";
  if (!name) throw fail(400, "name is required");
  const endpoints = cleanEndpoints(body.endpoints);
  const apis = APIS.filter((api) => endpoints[api]);
  if (!apis.length) throw fail(400, "at least one endpoint URL is required");
  const keys = applyKeys(body.keys ?? [], []);
  const headers = applyHeaders(body.headers, {});
  const provider = {
    id: newId("manual"),
    name,
    source: "manual",
    kind: "key",
    endpoints,
    defaultApi: pickDefaultApi(body.defaultApi, endpoints),
    keys: keys.pub,
    models: cleanModels(body.models ?? [], apis),
    off: Boolean(body.off),
  };
  if (Object.keys(headers.pub).length) provider.headers = headers.pub;
  writeProviderSecrets(store, provider.id, keys.secret, headers.secret);
  store.state.providers.push(provider);
  store.save();
  return provider;
}

export function patchManualProvider(store, id, body) {
  const provider = store.state.providers.find((item) => item.id === id);
  if (!provider) throw fail(404, "provider not found");
  if (provider.source !== "manual") throw fail(400, "providers synced from magpie are read-only here; change them in magpie and sync");
  if (!body || typeof body !== "object") throw fail(400, "a JSON object is required");
  const secrets = store.readSecrets();
  let keys = null;
  let headers = null;
  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 120) : "";
    if (!name) throw fail(400, "name must not be empty");
    provider.name = name;
  }
  if (body.endpoints !== undefined) {
    const endpoints = cleanEndpoints(body.endpoints);
    if (!Object.keys(endpoints).length) throw fail(400, "at least one endpoint URL is required");
    provider.endpoints = endpoints;
  }
  const apis = endpointApis(provider);
  if (body.defaultApi !== undefined || body.endpoints !== undefined) {
    provider.defaultApi = pickDefaultApi(body.defaultApi ?? provider.defaultApi, provider.endpoints);
  }
  if (body.keys !== undefined) {
    keys = applyKeys(body.keys, Array.isArray(secrets[id]) ? secrets[id] : []);
    provider.keys = keys.pub;
  }
  if (body.models !== undefined) provider.models = cleanModels(body.models, apis, provider.models);
  else if (body.endpoints !== undefined) {
    provider.models = provider.models.map((model) => {
      const kept = model.apis.filter((api) => apis.includes(api));
      return { ...model, apis: kept.length ? kept : apis };
    });
  }
  if (body.headers !== undefined) {
    headers = applyHeaders(body.headers, secrets[HEADER_SECRETS]?.[id]);
    if (Object.keys(headers.pub).length) provider.headers = headers.pub;
    else delete provider.headers;
  }
  if (body.off !== undefined) provider.off = Boolean(body.off);
  if (keys || headers) writeProviderSecrets(store, id, keys?.secret, headers?.secret);
  store.save();
  return provider;
}

export function deleteManualProvider(store, id) {
  const provider = store.state.providers.find((item) => item.id === id);
  if (!provider) throw fail(404, "provider not found");
  if (provider.source !== "manual") throw fail(400, "only manually added providers can be deleted");
  store.state.providers = store.state.providers.filter((item) => item.id !== id);
  const secrets = store.readSecrets();
  delete secrets[id];
  if (secrets[HEADER_SECRETS]) {
    delete secrets[HEADER_SECRETS][id];
    if (!Object.keys(secrets[HEADER_SECRETS]).length) delete secrets[HEADER_SECRETS];
  }
  store.writeSecrets(secrets);
  store.save();
}

// ---- 发请求时的解析 ----

// 剥离模型 id 的任意 prefix/ 前缀（如 g33:k16532/gpt-6.2-astra → gpt-6.2-astra）。
export function bareModelId(modelId) {
  const text = String(modelId ?? "").trim();
  const slash = text.lastIndexOf("/");
  return slash >= 0 ? text.slice(slash + 1) : text;
}

// 从模型基础名推断其原生协议偏好顺序；只对明确归属某协议家族的模型返回非空列表，其余交给供应商元数据与默认协议。
export function inferModelApis(modelId) {
  const bare = bareModelId(modelId).toLowerCase();
  if (!bare) return [];
  if (/^(?:(?:us|eu|ap|global)\.)?(?:anthropic\.)?claude(?:[-._:\s\d]|$)/.test(bare)) {
    return ["messages", "chat_completions"];
  }
  if (/^gemini(?:[-._:\s\d]|$)/.test(bare)) {
    return ["gemini", "chat_completions"];
  }
  if (/^(?:gpt-?(?:3(?:\.5|5)?|4[a-z]?|oss)|chatgpt)(?:[-._:\s]|$)/.test(bare)) {
    return ["chat_completions", "responses"];
  }
  if (
    /^gpt-?(?:[5-9]|\d{2})[a-z]?(?:[-._:\s]|$)/.test(bare)
    || /(?:^|[-._])codex(?:[-._:\s]|$)/.test(bare)
    || /^o[134](?:[-._:\s]|$)/.test(bare)
  ) {
    return ["responses", "chat_completions"];
  }
  return [];
}

// api: 'auto' → 模型只支持一种就用它（若与模型家族原生协议完全不交且供应商有对应协议，则按模型家族纠正）；
// 否则客户端预设对应的协议（prefer，供应商和模型都支持的话）；否则按模型名（含剥离 prefix/ 后）推断的原生协议；
// 否则供应商的默认协议（模型支持的话）；否则 Messages → Responses → Chat → Gemini 里第一个可用的。
// avoid：自动回退时排除已被上游拒绝的协议。
export function resolveApi(provider, modelId, wanted = "auto", { prefer, avoid = [], viaGateway = false } = {}) {
  const gateway = useGatewayRoute(provider, viaGateway);
  const mine = endpointApis(provider);
  if (wanted && wanted !== "auto") {
    if (!APIS.includes(wanted)) throw fail(400, `unknown api: ${wanted}`);
    if (!gateway && !mine.includes(wanted)) throw missingProtocol(provider, wanted);
    return wanted;
  }
  const available = mine.length ? mine : gateway ? APIS : [];
  if (!available.length) throw fail(400, `provider ${provider.name || provider.id} has no usable endpoint`);
  const allowed = avoid.length ? available.filter((api) => !avoid.includes(api)) : available;
  if (!allowed.length) return null;
  const model = provider.models?.find((item) => item.id === modelId);
  const bare = bareModelId(modelId);
  const bareModel = bare && bare !== modelId ? provider.models?.find((item) => item.id === bare) : null;
  const inferred = inferModelApis(modelId);
  let supported = model?.apis?.length ? model.apis.filter((api) => allowed.includes(api)) : [];
  if (!supported.length && bareModel?.apis?.length) {
    supported = bareModel.apis.filter((api) => allowed.includes(api));
  }
  if (!supported.length) supported = allowed;
  if (inferred.length && !supported.some((api) => inferred.includes(api)) && !(prefer && supported.includes(prefer))) {
    const matched = allowed.filter((api) => inferred.includes(api));
    if (matched.length) supported = matched;
  }
  if (supported.length === 1) return supported[0];
  if (prefer && supported.includes(prefer)) return prefer;
  const inferredPick = inferred.find((api) => supported.includes(api));
  if (inferredPick) return inferredPick;
  if (provider.defaultApi && supported.includes(provider.defaultApi)) return provider.defaultApi;
  return API_ORDER.find((api) => supported.includes(api)) || supported[0];
}

function chooseKey(keys, wantedId, providerName) {
  if (wantedId) {
    const found = keys.find((key) => key.id === wantedId);
    if (!found) throw fail(400, `the selected key of ${providerName} no longer exists`);
    return found;
  }
  return keys.find((key) => !key.off) || null;
}

// 返回 { baseUrl, apiKey, model, extraHeaders?, route, keyId?, keyHint?, secrets }。
// secrets 是要从结果里抹掉的敏感串（密钥、敏感请求头的值）。只在发请求的那一刻调用。
export function resolveTarget({ provider, model, api, keyId: wantedKey, configDir, store, viaGateway = false }) {
  const name = provider.name || provider.id;
  if (useGatewayRoute(provider, viaGateway)) {
    const magpieId = provider.magpieId || provider.id;
    if (api === "gemini") {
      return { baseUrl: gatewayGeminiBase(configDir), apiKey: "", model, gatewayProvider: magpieId, route: "gateway", secrets: [] };
    }
    return { baseUrl: gatewayBase(configDir), apiKey: "", model: `${magpieId}/${model}`, route: "gateway", secrets: [] };
  }
  let keys;
  let headers;
  let baseUrl = provider.endpoints?.[api];
  if (provider.source === "magpie") {
    const raw = readMagpie(configDir).providers.find((item) => item.id === (provider.magpieId || provider.id));
    if (!raw) throw fail(400, `${name} is no longer in magpie's providers.json; sync providers and try again`);
    keys = magpieKeys(raw);
    headers = raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers) ? raw.headers : undefined;
    baseUrl = magpieEndpoints(raw)[api] || baseUrl;
    if (!keys.length) throw fail(400, `${name} has no API key in magpie any more; sync providers and try again`);
  } else {
    const secrets = store.readSecrets();
    keys = (Array.isArray(secrets[provider.id]) ? secrets[provider.id] : []).map((entry) => ({
      ...entry,
      off: Boolean(provider.keys?.find((key) => key.id === entry.id)?.off),
    }));
    headers = secrets[HEADER_SECRETS]?.[provider.id];
  }
  if (!baseUrl) throw missingProtocol(provider, api);
  const key = chooseKey(keys, wantedKey, name);
  const extraHeaders = {};
  const sensitive = [];
  for (const [headerName, value] of Object.entries(headers || {})) {
    if (typeof value !== "string") continue;
    extraHeaders[headerName] = value;
    if (SENSITIVE_HEADER.test(headerName) && value.length >= 6) sensitive.push(value);
  }
  const target = { baseUrl, apiKey: key?.key || "", model, route: "direct", secrets: sensitive };
  if (Object.keys(extraHeaders).length) target.extraHeaders = extraHeaders;
  if (key) {
    target.keyId = key.id;
    target.keyHint = maskKey(key.key);
    target.secrets.push(key.key);
  }
  return target;
}

// 把对象里所有出现的敏感串换成掩码（上游的报错有时会把密钥原样回显）。
export function redactDeep(value, secrets) {
  const list = (secrets || []).filter((secret) => typeof secret === "string" && secret.length >= 4);
  if (!list.length) return value;
  const scrub = (text) => {
    let out = text;
    for (const secret of list) if (out.includes(secret)) out = out.split(secret).join(maskKey(secret));
    return out;
  };
  const walk = (item) => {
    if (typeof item === "string") return scrub(item);
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === "object") {
      const out = {};
      for (const [name, inner] of Object.entries(item)) out[scrub(name)] = walk(inner);
      return out;
    }
    return item;
  };
  return walk(value);
}

// 端点地址 → 该协议的根（去掉协议后缀；没有路径时补 /v1），用来拼 /models。
// Gemini 的端点可以是 API 根（…/v1beta）、模型集合（…/v1beta/models）或完整的生成地址（…/models/x:streamGenerateContent），
// 都收成 API 根；没有路径时补 /v1beta。
function apiRoot(endpoint, api) {
  const url = new URL(endpoint);
  let path = url.pathname.replace(/\/+$/, "");
  if (api === "gemini") {
    path = path.replace(/\/models\/[^/]+:(?:stream)?generateContent$/i, "").replace(/\/models$/, "");
    if (!path) path = "/v1beta";
  } else if (path.endsWith(SUFFIX[api])) path = path.slice(0, -SUFFIX[api].length);
  if (!path) path = "/v1";
  url.pathname = path;
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

// 从上游 /models 拉模型列表（直连的供应商）。返回模型 id 数组。
export async function fetchUpstreamModels({ provider, configDir, store, fetch: fetchImpl = fetch }) {
  const api = provider.defaultApi && provider.endpoints?.[provider.defaultApi] ? provider.defaultApi : endpointApis(provider)[0];
  if (!api) throw fail(400, "the provider has no endpoint");
  const target = resolveTarget({ provider, model: "", api, configDir, store });
  const headers = { accept: "application/json", ...(target.extraHeaders || {}) };
  if (target.apiKey) {
    if (api === "messages") {
      headers["x-api-key"] = target.apiKey;
      headers["anthropic-version"] = "2023-06-01";
    } else if (api === "gemini") {
      headers["x-goog-api-key"] = target.apiKey;
    } else {
      headers.authorization = `Bearer ${target.apiKey}`;
    }
  }
  let response;
  try {
    response = await fetchImpl(`${apiRoot(target.baseUrl, api)}/models`, { headers, signal: AbortSignal.timeout(15000), redirect: "error" });
  } catch (error) {
    throw fail(502, redactDeep(`the model list request failed: ${error?.message || error}`, target.secrets));
  }
  if (!response.ok) throw fail(502, `the model list request returned HTTP ${response.status}`);
  let body;
  try {
    body = await response.json();
  } catch {
    throw fail(502, "the model list response is not JSON");
  }
  const items = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : Array.isArray(body) ? body : null;
  if (!items) throw fail(502, "the model list response has no data array");
  const ids = [];
  for (const item of items) {
    let id = typeof item === "string" ? item : typeof item?.id === "string" ? item.id : typeof item?.name === "string" ? item.name : "";
    // Gemini 的模型列表是 { models: [{ name: "models/gemini-…" }] }。
    if (api === "gemini") id = id.replace(/^models\//, "");
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function mergeModelIds(provider, ids) {
  const apis = endpointApis(provider);
  provider.models = cleanModels(ids, apis, provider.models);
  return provider.models;
}
