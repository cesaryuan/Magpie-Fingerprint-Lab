// 镜像 Magpie catalog/family.go 的模型家族与版本规则，用于离线读取供应商缓存。
const SEPARATORS = /([-_/:@\[\]\s]+)/;
const VERSION = /^\d+(?:\.\d+)*$/;
const SIZE = /^(?:[a-z]?\d+(?:\.\d+)?|\d+x\d+(?:\.\d+)?)[bmkte]$/;
const TRAILING_VERSION = /^([a-z](?:[a-z.]*[a-z])?)(\d+(?:\.\d+)*)$/;
const LEADING_VERSION = /^(\d+(?:\.\d+)*)([a-z]+)$/;
const PREVIEWS = new Set(["preview", "exp", "experimental", "beta", "alpha"]);

// 读取家族和版本。参数规模保留在家族名内，日期或修订号从版本中单独取出。
function modelFamily(id) {
  const text = id.trim().toLowerCase();
  const parts = text.split(SEPARATORS);
  const words = parts.filter((_, index) => index % 2 === 0);
  const snapshots = words.map((word) => /^\d{4,}$|^0\d+$/.test(word));
  const snapshot = [];
  const version = [];
  let preview = false;
  let name = "";

  for (const [index, word] of words.entries()) {
    if (!word || word === "latest") continue;
    // 日期里的日或月有时没有前导零，如 12-2024 中的 12。
    if (/^\d{2}$/.test(word) && (snapshots[index - 1] || /^(?:19|20)\d{2}$/.test(words[index + 1] || ""))) {
      snapshots[index] = true;
    }
    if (snapshots[index]) {
      snapshot.push(word);
      continue;
    }
    if (PREVIEWS.has(word)) {
      preview = true;
      continue;
    }
    if (VERSION.test(word)) {
      version.push(...word.split(".").map(Number));
      continue;
    }

    let label = word;
    if (!SIZE.test(word)) {
      const trailing = TRAILING_VERSION.exec(word);
      const leading = trailing ? null : LEADING_VERSION.exec(word);
      if (trailing || leading) {
        const modelVersion = trailing ? trailing[2] : leading[1];
        label = trailing ? trailing[1] : leading[2];
        if (trailing && label === "v") label = "";
        version.push(...modelVersion.split(".").map(Number));
      }
    }
    if (label) name += (name ? parts[index * 2 - 1] : "") + label;
  }
  return { name: name || text, version, preview, snapshot: snapshot.join("-") };
}

// 同家族优先比较数字版本，再比较正式版、别名、发布日期和快照；平局保留先列出的模型。
function isNewer(candidate, current) {
  const a = candidate.family;
  const b = current.family;
  for (let i = 0; i < Math.min(a.version.length, b.version.length); i++) {
    if (a.version[i] !== b.version[i]) return a.version[i] > b.version[i];
  }
  if (a.version.length !== b.version.length) return a.version.length > b.version.length;
  if (a.preview !== b.preview) return b.preview;
  const alias = a.snapshot === "";
  if (alias !== (b.snapshot === "")) return alias;
  const released = candidate.model.released || "";
  const currentReleased = current.model.released || "";
  if (released !== currentReleased) return released > currentReleased;
  return a.snapshot > b.snapshot;
}

// 选出每个家族的最新模型，沿用这些模型在供应商列表中的顺序。
export function newestFamilyModels(models) {
  const latest = new Map();
  for (const [index, model] of models.entries()) {
    const family = modelFamily(model.id);
    const candidate = { model, family, index };
    const current = latest.get(family.name);
    if (!current || isNewer(candidate, current)) latest.set(family.name, candidate);
  }
  return [...latest.values()].sort((a, b) => a.index - b.index).map(({ model }) => model);
}
