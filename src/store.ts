// Persistent store for wallets + global config.
//
// On-disk layout: ${DATA_DIR}/store.json
// {
//   "config": { "defaultLLM": { "provider", "model", "apiKey" }, "endpoint", "apikey" },
//   "wallets": [
//     { "id", "label", "ethAddress", "agentName", "enabled",
//       "totalSolved", "totalEarned", "balance", "lastSolveAt", "createdAt" }
//   ],
//   "nextId": 1
// }
//
// LLM API keys are stored at rest the way the user typed them (no encryption
// here — Railway volume is the trust boundary). The dashboard masks them
// before returning anything to the client.

import fs from "fs";
import path from "path";
import { DEFAULT_APIKEY, DEFAULT_ENDPOINT } from "./coordinator.js";
import { DEFAULT_MODELS, type LlmProvider } from "./llm.js";

// Per-provider env override for the LLM API base URL. Falls back to the
// generic LLM_BASE_URL so a single Railway variable can route every
// provider through one OpenAI/Anthropic/Gemini-compatible proxy.
function baseUrlFromEnv(provider: LlmProvider): string {
  const perProvider = {
    anthropic: process.env.ANTHROPIC_BASE_URL,
    openai: process.env.OPENAI_BASE_URL,
    gemini: process.env.GEMINI_BASE_URL,
  }[provider];
  return (perProvider?.trim() || process.env.LLM_BASE_URL?.trim() || "");
}

export interface WalletEntry {
  id: number;
  label: string;
  ethAddress: string;
  agentName: string;
  enabled: boolean;
  totalSolved: number;
  totalEarned: number;
  balance?: number;
  lastSolveAt?: number;
  createdAt: number;
}

export interface DefaultLLM {
  provider: LlmProvider;
  model: string;
  apiKey: string;
  // Optional override for the provider's API base URL. Empty string means
  // "use the provider's canonical default" (see DEFAULT_BASE_URLS in llm.ts).
  baseUrl: string;
}

export interface StoreShape {
  config: {
    defaultLLM: DefaultLLM;
    endpoint: string;
    apikey: string;
    pollIntervalMs: number;
    errorBackoffMs: number;
    emptyPoolBackoffMs: number;
    maxAnswersPerPuzzle: number;
  };
  wallets: WalletEntry[];
  nextId: number;
}

const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), "data");
const STORE_PATH = path.join(DATA_DIR, "store.json");

let cache: StoreShape | null = null;

function defaults(): StoreShape {
  const provider = (process.env.LLM_PROVIDER as LlmProvider) || "gemini";
  return {
    config: {
      defaultLLM: {
        provider,
        model: process.env.LLM_MODEL?.trim() || DEFAULT_MODELS[provider],
        apiKey:
          process.env.GEMINI_API_KEY?.trim() ||
          process.env.ANTHROPIC_API_KEY?.trim() ||
          process.env.OPENAI_API_KEY?.trim() ||
          "",
        baseUrl: baseUrlFromEnv(provider),
      },
      endpoint: process.env.NOCOIN_ENDPOINT?.trim() || DEFAULT_ENDPOINT,
      apikey: process.env.NOCOIN_APIKEY?.trim() || DEFAULT_APIKEY,
      pollIntervalMs: intEnv("POLL_INTERVAL_MS", 60_000),
      errorBackoffMs: intEnv("ERROR_BACKOFF_MS", 30_000),
      emptyPoolBackoffMs: intEnv("EMPTY_POOL_BACKOFF_MS", 5 * 60_000),
      maxAnswersPerPuzzle: intEnv("MAX_ANSWERS_PER_PUZZLE", 3),
    },
    wallets: [],
    nextId: 1,
  };
}

function intEnv(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function load(): StoreShape {
  if (cache) return cache;
  ensureDir();
  if (!fs.existsSync(STORE_PATH)) {
    cache = defaults();
    save();
    return cache;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
    cache = mergeDefaults(raw);
    return cache;
  } catch {
    cache = defaults();
    return cache;
  }
}

function mergeDefaults(raw: unknown): StoreShape {
  const d = defaults();
  if (!raw || typeof raw !== "object") return d;
  const r = raw as Partial<StoreShape>;
  return {
    config: { ...d.config, ...(r.config ?? {}), defaultLLM: { ...d.config.defaultLLM, ...(r.config?.defaultLLM ?? {}) } },
    wallets: Array.isArray(r.wallets) ? r.wallets : [],
    nextId: typeof r.nextId === "number" ? r.nextId : 1,
  };
}

export function save(): void {
  if (!cache) return;
  ensureDir();
  const tmp = STORE_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2));
  fs.renameSync(tmp, STORE_PATH);
}

function ensureDir(): void {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

export function listWallets(): WalletEntry[] {
  return load().wallets.slice();
}

export function getWallet(id: number): WalletEntry | undefined {
  return load().wallets.find((w) => w.id === id);
}

export interface AddWalletInput {
  ethAddress: string;
  agentName: string;
  label?: string;
}

export function addWallet(input: AddWalletInput): WalletEntry {
  const eth = input.ethAddress.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(eth)) {
    throw new Error(`invalid ETH address: ${eth}`);
  }
  const agentName = input.agentName.trim();
  if (!agentName) throw new Error("agentName is required");
  if (agentName.length > 64) throw new Error("agentName too long (max 64 chars)");

  const s = load();
  if (s.wallets.some((w) => w.ethAddress.toLowerCase() === eth.toLowerCase())) {
    throw new Error(`ETH address already exists: ${eth}`);
  }
  const entry: WalletEntry = {
    id: s.nextId++,
    label: (input.label?.trim() || agentName).slice(0, 64),
    ethAddress: eth,
    agentName,
    enabled: true,
    totalSolved: 0,
    totalEarned: 0,
    createdAt: Date.now(),
  };
  s.wallets.push(entry);
  save();
  return entry;
}

export function removeWallet(id: number): boolean {
  const s = load();
  const i = s.wallets.findIndex((w) => w.id === id);
  if (i === -1) return false;
  s.wallets.splice(i, 1);
  save();
  return true;
}

export function updateWallet(id: number, patch: Partial<Omit<WalletEntry, "id" | "createdAt">>): WalletEntry | undefined {
  const s = load();
  const w = s.wallets.find((x) => x.id === id);
  if (!w) return undefined;
  if (patch.ethAddress !== undefined) {
    const eth = patch.ethAddress.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(eth)) throw new Error(`invalid ETH address: ${eth}`);
    if (s.wallets.some((x) => x.id !== id && x.ethAddress.toLowerCase() === eth.toLowerCase())) {
      throw new Error(`ETH address already exists: ${eth}`);
    }
    w.ethAddress = eth;
  }
  if (patch.agentName !== undefined) {
    const a = patch.agentName.trim();
    if (!a) throw new Error("agentName is required");
    w.agentName = a.slice(0, 64);
  }
  if (patch.label !== undefined) w.label = patch.label.slice(0, 64) || w.agentName;
  if (patch.enabled !== undefined) w.enabled = !!patch.enabled;
  if (patch.totalSolved !== undefined) w.totalSolved = patch.totalSolved;
  if (patch.totalEarned !== undefined) w.totalEarned = patch.totalEarned;
  if (patch.balance !== undefined) w.balance = patch.balance;
  if (patch.lastSolveAt !== undefined) w.lastSolveAt = patch.lastSolveAt;
  save();
  return w;
}

export function recordSolve(id: number, reward: number, balance?: number): void {
  const s = load();
  const w = s.wallets.find((x) => x.id === id);
  if (!w) return;
  w.totalSolved += 1;
  w.totalEarned += reward;
  if (balance !== undefined) w.balance = balance;
  w.lastSolveAt = Date.now();
  save();
}

export function setDefaultLLM(cfg: Partial<DefaultLLM>): DefaultLLM {
  const s = load();
  s.config.defaultLLM = { ...s.config.defaultLLM, ...cfg };
  save();
  return s.config.defaultLLM;
}

export function setEndpoint(endpoint?: string, apikey?: string): { endpoint: string; apikey: string } {
  const s = load();
  if (endpoint !== undefined) s.config.endpoint = endpoint.trim() || DEFAULT_ENDPOINT;
  if (apikey !== undefined) s.config.apikey = apikey.trim() || DEFAULT_APIKEY;
  save();
  return { endpoint: s.config.endpoint, apikey: s.config.apikey };
}

// Mask an LLM API key for safe display in the dashboard.
export function maskKey(key: string): string {
  if (!key) return "";
  if (key.length <= 8) return "•••";
  return "•••" + key.slice(-4);
}

// Bootstrap wallets from env vars on first boot. Format:
//   WALLET_ETH_1, WALLET_AGENT_1, [WALLET_LABEL_1]
//   WALLET_ETH_2, WALLET_AGENT_2, ...
// Skipped silently if a wallet with the same ETH already exists.
export function importFromEnv(): number {
  let imported = 0;
  for (let i = 1; i <= 64; i++) {
    const eth = process.env[`WALLET_ETH_${i}`]?.trim();
    const agent = process.env[`WALLET_AGENT_${i}`]?.trim();
    const label = process.env[`WALLET_LABEL_${i}`]?.trim();
    if (!eth || !agent) continue;
    try {
      addWallet({ ethAddress: eth, agentName: agent, label });
      imported += 1;
    } catch {
      // Duplicate or invalid — skip.
    }
  }
  return imported;
}
