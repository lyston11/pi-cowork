import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface MemoryProfile {
  runner: "http" | "pi-cli";
  /** HTTP only; omitted means OpenAI-compatible. */
  protocol?: "openai" | "anthropic";
  /** HTTP only: the API root ending in /v1, NOT /chat/completions or /messages. */
  baseUrl?: string;
  /** pi-cli requires an explicit provider/model, never a fuzzy model selection. */
  model: string;
  /** HTTP only: the name of an environment variable on this machine, never a key. */
  apiKeyEnv?: string;
  timeoutMs: number;
}

export interface MemoryConfig {
  enabled: boolean;
  profiles: Record<string, MemoryProfile>;
  /** Empty only for a disabled configuration with no selected profile. */
  defaultProfile: string;
  fallbackProfiles: string[];
  maxConcurrency: number;
  maxAttempts: number;
  debounceMs: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxCallsPerDay: number;
  maxTokensPerDay: number;
}

const defaults = {
  maxConcurrency: 1, maxAttempts: 3, debounceMs: 30_000,
  maxInputTokens: 6_000, maxOutputTokens: 2_000,
  maxCallsPerDay: 100, maxTokensPerDay: 200_000,
};
const configKeys = ["enabled", "profiles", "defaultProfile", "fallbackProfiles", ...Object.keys(defaults)];
const maxConfigBytes = 512 * 1024;
const maxTimerMs = 300_000; // Five minutes per attempt, including CLI startup.

function invalid(reason: string): never { throw new Error(reason); }
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}
function fields(value: unknown, allowed: string[]): asserts value is Record<string, unknown> {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) invalid("unknown or invalid fields");
}
function integer(value: unknown, minimum = 1, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) invalid("invalid numeric limit");
  return value;
}
function name(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
}
function model(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && value.length > 0
    && value.trim() === value && !/[\s\x00-\x1f\x7f]/.test(value);
}
function httpUrl(value: unknown, authenticated: boolean): string {
  if (typeof value !== "string" || value.length > 2048 || /[\s\\?#]/.test(value)
      || !/^https?:\/\//.test(value)) invalid("invalid HTTP base URL");
  let url: URL;
  try { url = new URL(value); } catch { return invalid("invalid HTTP base URL"); }
  // Check the original authority too: URL normalizes empty credentials and numeric hosts.
  const authority = value.slice(value.indexOf("://") + 3).split("/")[0];
  const host = url.hostname.toLowerCase();
  const loopback = host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
  if (authority.includes("@") || url.username || url.password || url.search || url.hash
      || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback && !authenticated))
      || !/\/v1\/?$/.test(url.pathname) || /%(?![a-fA-F0-9]{2})/.test(value)) invalid("invalid HTTP base URL");
  return url.href.replace(/\/$/, "");
}
function profile(value: unknown): MemoryProfile {
  if (!object(value)) invalid("invalid profile");
  if (value.runner === "http") {
    fields(value, ["runner", "protocol", "baseUrl", "model", "apiKeyEnv", "timeoutMs"]);
    if (!model(value.model)) invalid("invalid profile model");
    if (value.protocol !== undefined && value.protocol !== "openai" && value.protocol !== "anthropic") invalid("invalid HTTP protocol");
    if (value.apiKeyEnv !== undefined && (typeof value.apiKeyEnv !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value.apiKeyEnv))) invalid("invalid API key environment name");
    return {
      runner: "http", protocol: value.protocol ?? "openai", model: value.model,
      baseUrl: httpUrl(value.baseUrl, value.apiKeyEnv !== undefined),
      ...(value.apiKeyEnv === undefined ? {} : { apiKeyEnv: value.apiKeyEnv }),
      timeoutMs: value.timeoutMs === undefined ? 60_000 : integer(value.timeoutMs, 1, maxTimerMs),
    };
  }
  fields(value, ["runner", "model", "timeoutMs"]);
  if (value.runner !== "pi-cli" || !model(value.model)
      || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[^\s*?]+$/.test(value.model)) invalid("invalid pi-cli profile");
  return { runner: "pi-cli", model: value.model, timeoutMs: value.timeoutMs === undefined ? 60_000 : integer(value.timeoutMs, 1, maxTimerMs) };
}
function parse(value: unknown): MemoryConfig {
  fields(value, configKeys);
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") invalid("invalid enabled flag");
  if (value.profiles !== undefined && !object(value.profiles)) invalid("invalid profiles dictionary");
  if (Object.keys(value.profiles ?? {}).length > 64) invalid("too many profiles");
  const profiles: Record<string, MemoryProfile> = {};
  for (const [key, entry] of Object.entries(value.profiles ?? {})) {
    if (!name(key) || ["__proto__", "constructor", "prototype"].includes(key)) invalid("invalid profile name");
    profiles[key] = profile(entry);
  }
  const defaultProfile = value.defaultProfile === undefined ? "" : value.defaultProfile;
  if (typeof defaultProfile !== "string" || (defaultProfile !== "" && (!name(defaultProfile) || !Object.hasOwn(profiles, defaultProfile)))) invalid("invalid default profile");
  const enabled = value.enabled ?? (defaultProfile !== "");
  if (enabled && !defaultProfile) invalid("enabled memory requires a default profile");
  const fallbackProfiles = value.fallbackProfiles === undefined ? [] : value.fallbackProfiles;
  if (!Array.isArray(fallbackProfiles) || fallbackProfiles.some(key => !name(key) || !Object.hasOwn(profiles, key))
      || new Set(fallbackProfiles).size !== fallbackProfiles.length) invalid("invalid fallback profiles");
  const limits = { ...defaults };
  for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
    if (value[key] !== undefined) limits[key] = integer(value[key], ["debounceMs", "maxCallsPerDay", "maxTokensPerDay"].includes(key) ? 0 : 1, key === "maxAttempts" ? 100 : key === "maxConcurrency" ? 16 : key === "debounceMs" ? 2_147_483_647 : Number.MAX_SAFE_INTEGER);
  }
  return { enabled, profiles, defaultProfile, fallbackProfiles, ...limits };
}

/** User-level only. No discovery in cwd, repository, or parent directories, and no writes.
 * Missing/invalid configuration is disabled (config:null), with a non-sensitive gap.
 * A relative state override is rejected rather than resolved against the repository. */
export function loadMemoryConfig(): { config: MemoryConfig | null; path: string; gap?: string } {
  const stateDir = process.env.PI_COWORK_STATE_DIR || join(homedir(), ".pi", "agent", "state", "pi-handoff");
  const path = join(stateDir, "memory-config.json");
  if (!isAbsolute(stateDir)) return { config: null, path, gap: "Invalid memory configuration: state directory must be absolute" };
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch (error) {
    return { config: null, path, gap: (error as NodeJS.ErrnoException).code === "ENOENT" ? "Memory configuration is missing; compression disabled" : "Memory configuration could not be read; compression disabled" };
  }
  try {
    if (!fstatSync(fd).isFile()) invalid("configuration must be a regular file");
    const data = Buffer.alloc(maxConfigBytes + 1);
    let size = 0;
    while (size < data.length) {
      const count = readSync(fd, data, size, data.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > maxConfigBytes) invalid("configuration is too large");
    let value: unknown;
    try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, size))); }
    catch { return { config: null, path, gap: "Invalid memory configuration: malformed JSON" }; }
    try { return { config: parse(value), path }; }
    catch (error) { return { config: null, path, gap: `Invalid memory configuration: ${(error as Error).message}` }; }
  } catch {
    return { config: null, path, gap: "Invalid memory configuration: unreadable or oversized file" };
  } finally { closeSync(fd); }
}
