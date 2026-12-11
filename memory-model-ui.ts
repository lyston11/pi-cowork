import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { loadMemoryConfig, type MemoryConfig, type MemoryProfile } from "./memory-config.ts";
import { MemoryBudget } from "./memory-budget.ts";

const ALLOWED_PI_CLI_APIS = new Set([
  "openai-completions",
  "openai-responses",
  "azure-openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
]);

const PI_CLI_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[^\s*?]+$/;
const PROFILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export interface DiscoveredLocalModel {
  ref: string;
  provider: string;
  id: string;
  name: string;
  api: string;
  supported: boolean;
  unsupportedReason?: string;
  isPiDefault?: boolean;
}

export interface MemoryModelUiState {
  configPath: string;
  modelsSourcePath: string | null;
  enabled: boolean;
  defaultProfile: string;
  fallbackProfiles: string[];
  primaryModel: string | null;
  fallbackModel: string | null;
  limits: {
    maxConcurrency: number;
    maxAttempts: number;
    debounceMs: number;
    maxInputTokens: number;
    maxOutputTokens: number;
    maxCallsPerDay: number;
    maxTokensPerDay: number;
  };
  gap: string | null;
  customProfiles: { key: string; runner: "http"; protocol: "openai" | "anthropic"; model: string }[];
  models: DiscoveredLocalModel[];
  budget: { utcDay: string; calls: number; tokens: number; active: number; unknown: number } | null;
}

export type MemoryModelAction =
  | { action: "read" }
  | {
      action: "save";
      enabled: boolean;
      primaryModel?: string | null;
      fallbackModel?: string | null;
      maxCallsPerDay?: number;
      maxTokensPerDay?: number;
      maxConcurrency?: number;
      maxInputTokens?: number;
      maxOutputTokens?: number;
    };

function resolveAgentDir(): string | null {
  let agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  if (agentDir === "~" || agentDir.startsWith("~/")) agentDir = join(homedir(), agentDir.slice(2));
  return isAbsolute(agentDir) ? agentDir : null;
}

function readPiDefaultRef(agentDir: string): string | null {
  const settingsPath = join(agentDir, "settings.json");
  if (!existsSync(settingsPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    const provider = typeof parsed.defaultProvider === "string" ? parsed.defaultProvider.trim() : "";
    const model = typeof parsed.defaultModel === "string" ? parsed.defaultModel.trim() : "";
    return provider && model ? `${provider}/${model}` : null;
  } catch {
    return null;
  }
}

/** Read-only discovery of local Pi models. Never reads auth.json or returns API keys/headers/URLs. */
export function discoverLocalModels(): { models: DiscoveredLocalModel[]; modelsSourcePath: string | null } {
  const agentDir = resolveAgentDir();
  if (!agentDir) return { models: [], modelsSourcePath: null };
  const modelsPath = join(agentDir, "models.json");
  if (!existsSync(modelsPath)) return { models: [], modelsSourcePath: null };
  const piDefault = readPiDefaultRef(agentDir);
  try {
    const parsed = JSON.parse(readFileSync(modelsPath, "utf8")) as Record<string, unknown>;
    const providers = parsed?.providers;
    if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
      return { models: [], modelsSourcePath: modelsPath };
    }
    const seen = new Map<string, DiscoveredLocalModel>();
    for (const [provider, rawCfg] of Object.entries(providers as Record<string, unknown>)) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(provider)) continue;
      if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) continue;
      const cfg = rawCfg as Record<string, unknown>;
      const providerApi = typeof cfg.api === "string" ? cfg.api.trim() : "";
      const rawModels = Array.isArray(cfg.models) ? cfg.models : [];
      for (const entry of rawModels) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const m = entry as Record<string, unknown>;
        const id = typeof m.id === "string" ? m.id.trim() : "";
        if (!id || /[\s*?\x00-\x1f\x7f]/.test(id)) continue;
        const ref = `${provider}/${id}`;
        if (!PI_CLI_MODEL_RE.test(ref)) continue;
        const api = (typeof m.api === "string" && m.api.trim()) || providerApi || "unknown";
        const compat = m.compat && typeof m.compat === "object" && !Array.isArray(m.compat)
          ? (m.compat as Record<string, unknown>)
          : undefined;
        let supported = true;
        let unsupportedReason: string | undefined;
        if (!ALLOWED_PI_CLI_APIS.has(api)) {
          supported = false;
          unsupportedReason = `协议 ${api} 暂不支持后台压缩`;
        } else if (compat?.supportsMaxOutputTokens === false) {
          supported = false;
          unsupportedReason = "模型标记不支持 maxOutputTokens 预算控制";
        }
        const displayName = typeof m.name === "string" && m.name.trim() ? m.name.trim() : id;
        seen.set(ref, {
          ref,
          provider,
          id,
          name: displayName,
          api,
          supported,
          ...(unsupportedReason ? { unsupportedReason } : {}),
          ...(piDefault === ref ? { isPiDefault: true } : {}),
        });
      }
    }
    const models = [...seen.values()].sort((a, b) => {
      if (a.supported !== b.supported) return a.supported ? -1 : 1;
      if (Boolean(a.isPiDefault) !== Boolean(b.isPiDefault)) return a.isPiDefault ? -1 : 1;
      return a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id);
    });
    return { models, modelsSourcePath: modelsPath };
  } catch {
    return { models: [], modelsSourcePath: modelsPath };
  }
}

function readTodayBudget(stateDir: string): MemoryModelUiState["budget"] {
  const budgetPath = join(stateDir, "memory-budget.sqlite");
  if (!existsSync(budgetPath)) return null;
  let budget: MemoryBudget | undefined;
  try {
    budget = new MemoryBudget(stateDir, { readOnly: true });
    const utcDay = new Date().toISOString().slice(0, 10);
    const u = budget.usage(utcDay);
    return { utcDay: u.utcDay, calls: u.calls, tokens: u.tokens, active: u.active, unknown: u.unknown };
  } catch {
    return null;
  } finally {
    try { budget?.close(); } catch {}
  }
}

function profileToModelRef(key: string, profile: MemoryProfile | undefined): string | null {
  if (!key || !profile) return null;
  return profile.runner === "pi-cli" ? profile.model : `profile:${key}`;
}

export function readMemoryModelUiState(): MemoryModelUiState {
  const loaded = loadMemoryConfig();
  const config = loaded.config;
  const { models, modelsSourcePath } = discoverLocalModels();
  const stateDir = dirname(loaded.path);
  const budget = readTodayBudget(stateDir);
  const customProfiles: MemoryModelUiState["customProfiles"] = [];
  if (config) {
    for (const [key, entry] of Object.entries(config.profiles)) {
      if (entry.runner === "http") {
        customProfiles.push({
          key,
          runner: "http",
          protocol: entry.protocol ?? "openai",
          model: entry.model,
        });
      }
    }
  }
  const primaryProfile = config && config.defaultProfile ? config.profiles[config.defaultProfile] : undefined;
  const firstFallbackKey = config?.fallbackProfiles?.[0] ?? "";
  const fallbackProfile = config && firstFallbackKey ? config.profiles[firstFallbackKey] : undefined;
  return {
    configPath: loaded.path,
    modelsSourcePath,
    enabled: config?.enabled ?? false,
    defaultProfile: config?.defaultProfile ?? "",
    fallbackProfiles: config?.fallbackProfiles ?? [],
    primaryModel: profileToModelRef(config?.defaultProfile ?? "", primaryProfile),
    fallbackModel: profileToModelRef(firstFallbackKey, fallbackProfile),
    limits: {
      maxConcurrency: config?.maxConcurrency ?? 2,
      maxAttempts: config?.maxAttempts ?? 3,
      debounceMs: config?.debounceMs ?? 30_000,
      maxInputTokens: config?.maxInputTokens ?? 12_000,
      maxOutputTokens: config?.maxOutputTokens ?? 1_400,
      maxCallsPerDay: config?.maxCallsPerDay ?? 80,
      maxTokensPerDay: config?.maxTokensPerDay ?? 220_000,
    },
    gap: loaded.gap ?? null,
    customProfiles,
    models,
    budget,
  };
}

function checkInt(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} 必须是 ${min}–${max} 之间的整数`);
  }
  return value;
}

export function parseMemoryModelAction(input: unknown): MemoryModelAction {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("无效的记忆模型配置操作");
  }
  const raw = input as Record<string, unknown>;
  const action = raw.action;
  if (action === "read") {
    if (Object.keys(raw).some((k) => k !== "action")) throw new Error("read 操作不接受额外字段");
    return { action: "read" };
  }
  if (action !== "save") throw new Error("不支持的记忆模型配置操作");
  const allowed = new Set([
    "action", "enabled", "primaryModel", "fallbackModel",
    "maxCallsPerDay", "maxTokensPerDay", "maxConcurrency", "maxInputTokens", "maxOutputTokens",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`不允许的配置字段：${key}`);
  }
  if (typeof raw.enabled !== "boolean") throw new Error("enabled 必须是布尔值");
  const primaryModel = raw.primaryModel === undefined || raw.primaryModel === null
    ? null
    : typeof raw.primaryModel === "string"
      ? (raw.primaryModel.trim() || null)
      : (() => { throw new Error("主模型格式无效"); })();
  const fallbackModel = raw.fallbackModel === undefined || raw.fallbackModel === null
    ? null
    : typeof raw.fallbackModel === "string"
      ? (raw.fallbackModel.trim() || null)
      : (() => { throw new Error("备用模型格式无效"); })();
  return {
    action: "save",
    enabled: raw.enabled,
    primaryModel,
    fallbackModel,
    ...(raw.maxCallsPerDay !== undefined ? { maxCallsPerDay: checkInt(raw.maxCallsPerDay, "每日调用次数上限", 0, 100_000) } : {}),
    ...(raw.maxTokensPerDay !== undefined ? { maxTokensPerDay: checkInt(raw.maxTokensPerDay, "每日保守预算上限", 0, 100_000_000) } : {}),
    ...(raw.maxConcurrency !== undefined ? { maxConcurrency: checkInt(raw.maxConcurrency, "并发数", 1, 16) } : {}),
    ...(raw.maxInputTokens !== undefined ? { maxInputTokens: checkInt(raw.maxInputTokens, "单次输入预算", 1_000, 100_000) } : {}),
    ...(raw.maxOutputTokens !== undefined ? { maxOutputTokens: checkInt(raw.maxOutputTokens, "单次输出预算", 256, 16_000) } : {}),
  };
}

function makeProfileKey(modelRef: string, used: Set<string>): string {
  let base = modelRef.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[^a-zA-Z0-9]+/, "").slice(0, 100);
  if (!base || !PROFILE_NAME_RE.test(base) || ["__proto__", "constructor", "prototype"].includes(base)) {
    base = "pi-model";
  }
  let candidate = base;
  let i = 2;
  while (used.has(candidate)) {
    candidate = `${base.slice(0, 118)}-${i++}`;
  }
  used.add(candidate);
  return candidate;
}

export function saveMemoryModelUiConfig(input: Extract<MemoryModelAction, { action: "save" }>): { ok: true; state: MemoryModelUiState } {
  const loaded = loadMemoryConfig();
  const prev: MemoryConfig | null = loaded.config;
  const { models } = discoverLocalModels();
  const discoveredByRef = new Map(models.map((m) => [m.ref, m]));

  // Keep existing custom HTTP profiles untouched; keep existing pi-cli profile keys for stable naming.
  const profiles: Record<string, MemoryProfile> = {};
  const existingPiKeyByModel = new Map<string, string>();
  const usedKeys = new Set<string>();
  if (prev) {
    for (const [key, entry] of Object.entries(prev.profiles)) {
      if (entry.runner === "http") {
        profiles[key] = { ...entry };
        usedKeys.add(key);
      } else if (entry.runner === "pi-cli") {
        existingPiKeyByModel.set(entry.model, key);
      }
    }
  }

  const resolveModelToProfileKey = (spec: string, label: string): string => {
    if (spec.startsWith("profile:")) {
      const key = spec.slice("profile:".length);
      if (!Object.hasOwn(profiles, key)) throw new Error(`${label}引用的自定义档位不存在：${key}`);
      return key;
    }
    if (!PI_CLI_MODEL_RE.test(spec) || spec.length > 512) {
      throw new Error(`${label}必须是 provider/model 格式（例如 cpr/gpt-6.1-sol-fast）`);
    }
    const found = discoveredByRef.get(spec);
    if (found && !found.supported) {
      throw new Error(`${label}不可用：${found.unsupportedReason ?? "协议不支持"}`);
    }
    const existingKey = existingPiKeyByModel.get(spec);
    const key = existingKey && !usedKeys.has(existingKey) ? (usedKeys.add(existingKey), existingKey) : makeProfileKey(spec, usedKeys);
    const prevTimeout = existingKey && prev?.profiles[existingKey]?.timeoutMs ? prev.profiles[existingKey].timeoutMs : 60_000;
    profiles[key] = { runner: "pi-cli", model: spec, timeoutMs: prevTimeout };
    return key;
  };

  let defaultProfile = "";
  const fallbackProfiles: string[] = [];

  if (input.primaryModel) {
    defaultProfile = resolveModelToProfileKey(input.primaryModel, "主模型");
  } else if (input.enabled) {
    throw new Error("启用后台记忆压缩时必须选择主模型");
  }

  if (input.fallbackModel) {
    if (input.primaryModel && input.fallbackModel === input.primaryModel) {
      throw new Error("备用模型不能与主模型相同");
    }
    const fbKey = resolveModelToProfileKey(input.fallbackModel, "备用模型");
    if (fbKey !== defaultProfile) fallbackProfiles.push(fbKey);
  }

  const nextConfig: Record<string, unknown> = {
    enabled: input.enabled,
    defaultProfile,
    fallbackProfiles,
    profiles,
    maxConcurrency: input.maxConcurrency ?? prev?.maxConcurrency ?? 2,
    maxAttempts: prev?.maxAttempts ?? 3,
    debounceMs: prev?.debounceMs ?? 30_000,
    maxInputTokens: input.maxInputTokens ?? prev?.maxInputTokens ?? 12_000,
    maxOutputTokens: input.maxOutputTokens ?? prev?.maxOutputTokens ?? 1_400,
    maxCallsPerDay: input.maxCallsPerDay ?? prev?.maxCallsPerDay ?? 80,
    maxTokensPerDay: input.maxTokensPerDay ?? prev?.maxTokensPerDay ?? 220_000,
  };

  const stateDir = dirname(loaded.path);
  if (!isAbsolute(stateDir)) throw new Error("记忆配置状态目录必须是绝对路径");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const tmpPath = join(stateDir, `.memory-config-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(nextConfig, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmpPath, loaded.path);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }

  const verified = loadMemoryConfig();
  if (verified.gap || !verified.config) {
    throw new Error(`配置校验失败：${verified.gap ?? "无法重新读取配置"}`);
  }
  return { ok: true, state: readMemoryModelUiState() };
}

export function runMemoryModelAction(input: unknown): MemoryModelUiState | { ok: true; state: MemoryModelUiState } {
  const parsed = parseMemoryModelAction(input);
  if (parsed.action === "read") return readMemoryModelUiState();
  return saveMemoryModelUiConfig(parsed);
}
