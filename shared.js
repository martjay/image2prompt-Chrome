/* Shared constants & helpers for Image2Prompt (background / popup). */
const STORAGE_KEYS = {
  apiKey: "ript_api_key",
  apiUrl: "ript_api_url",
  model: "ript_model",
  draft: "ript_binding_draft",
  profiles: "ript_profiles",
  activeProfileId: "ript_active_profile_id",
  options: "ript_options"
};

const BINDING_STORAGE_KEYS = [
  STORAGE_KEYS.apiKey,
  STORAGE_KEYS.apiUrl,
  STORAGE_KEYS.model
];

const DEFAULT_API_URL = "https://api.openai.com/v1/responses";
const DEFAULT_MODEL = "gpt-5.6-sol";
const LOCAL_DEFAULT_API_URL = "http://127.0.0.1:28583/v1/chat/completions";
const LOCAL_DEFAULT_MODEL = "#gpt-5.6-sol";

const DEFAULT_OPTIONS = {
  imageMode: "compressed",
  imageMaxSide: 1280,
  imageQuality: 0.85,
  connectionTimeoutMs: 20000,
  analysisTimeoutMs: 120000,
  preferStreaming: false,
  hoverBadge: true
};

const CONNECTION_PRESETS = {
  openai: {
    id: "openai",
    name: "OpenAI",
    apiUrl: DEFAULT_API_URL,
    model: DEFAULT_MODEL
  },
  local: {
    id: "local",
    name: "Local",
    apiUrl: LOCAL_DEFAULT_API_URL,
    model: LOCAL_DEFAULT_MODEL
  }
};

function t(key, substitutions = []) {
  const message = (typeof chrome !== "undefined" && chrome.i18n?.getMessage)
    ? (chrome.i18n.getMessage(key) || key)
    : key;
  const values = Array.isArray(substitutions) ? substitutions : [substitutions];
  return message.replace(/\{(\d+)\}/g, (match, index) => (
    values[Number(index)] === undefined ? match : String(values[Number(index)])
  ));
}

function createProfileId() {
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeOptions(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const imageMode = source.imageMode === "original" ? "original" : "compressed";
  const imageMaxSide = clampNumber(source.imageMaxSide, 512, 4096, DEFAULT_OPTIONS.imageMaxSide);
  const imageQuality = clampNumber(source.imageQuality, 0.4, 1, DEFAULT_OPTIONS.imageQuality);
  const connectionTimeoutMs = clampNumber(
    source.connectionTimeoutMs,
    5000,
    120000,
    DEFAULT_OPTIONS.connectionTimeoutMs
  );
  const analysisTimeoutMs = clampNumber(
    source.analysisTimeoutMs,
    15000,
    600000,
    DEFAULT_OPTIONS.analysisTimeoutMs
  );
  return {
    imageMode,
    imageMaxSide,
    imageQuality,
    connectionTimeoutMs,
    analysisTimeoutMs,
    preferStreaming: source.preferStreaming !== false,
    hoverBadge: source.hoverBadge !== false
  };
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function isValidApiUrl(value) {
  try {
    const url = new URL(String(value || "").trim());
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function isLocalApiHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "127.0.0.1" || host === "localhost" || host === "::1") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return false;
}

function getApiOriginPattern(value) {
  const url = new URL(String(value || "").trim());
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(t("invalidApiUrlFormat"));
  }
  return `${url.origin}/*`;
}

async function requestApiOriginAccess(value) {
  try {
    const url = new URL(String(value || "").trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;

    // Local reverse proxies are covered by required host_permissions.
    if (isLocalApiHost(url.hostname)) return true;

    const originPattern = `${url.origin}/*`;
    if (await chrome.permissions.contains({ origins: [originPattern] })) {
      return true;
    }

    // Broader optional permission fallback for some Chromium forks.
    const broadPattern = url.protocol === "http:" ? "http://*/*" : "https://*/*";
    if (await chrome.permissions.contains({ origins: [broadPattern] })) {
      return true;
    }

    const granted = await chrome.permissions.request({ origins: [originPattern] });
    if (granted) return true;
    return await chrome.permissions.request({ origins: [broadPattern] }).catch(() => false);
  } catch {
    return false;
  }
}

async function hasApiOriginAccess(value) {
  try {
    const url = new URL(String(value || "").trim());
    if (isLocalApiHost(url.hostname)) return true;
    const originPattern = `${url.origin}/*`;
    if (await chrome.permissions.contains({ origins: [originPattern] })) return true;
    const broadPattern = url.protocol === "http:" ? "http://*/*" : "https://*/*";
    return await chrome.permissions.contains({ origins: [broadPattern] });
  } catch {
    return false;
  }
}

function normalizeApiKey(value) {
  let normalized = String(value || "").trim();
  const wrappers = [
    ["《", "》"],
    ["〈", "〉"],
    ["“", "”"],
    ["‘", "’"],
    ["\"", "\""],
    ["'", "'"]
  ];
  const wrapper = wrappers.find(([start, end]) => (
    normalized.startsWith(start) && normalized.endsWith(end)
  ));
  if (wrapper && normalized.length > 2) {
    normalized = normalized.slice(wrapper[0].length, -wrapper[1].length).trim();
  }
  return normalized;
}

function profileFromBinding(settings, name = "Default") {
  return {
    id: createProfileId(),
    name,
    apiUrl: String(settings?.[STORAGE_KEYS.apiUrl] || "").trim(),
    apiKey: String(settings?.[STORAGE_KEYS.apiKey] || ""),
    model: String(settings?.[STORAGE_KEYS.model] || "").trim()
  };
}

function exportConfigPayload({ profiles, activeProfileId, options }) {
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    activeProfileId: activeProfileId || null,
    options: normalizeOptions(options),
    profiles: (profiles || []).map((profile) => ({
      id: profile.id,
      name: profile.name,
      apiUrl: profile.apiUrl,
      apiKey: profile.apiKey,
      model: profile.model
    }))
  };
}
