// Per-wallet mining loop manager.
//
// Each enabled wallet runs an independent async loop:
//   1. GET puzzle for that wallet's ETH.
//   2. Ask the configured LLM for candidate answers.
//   3. POST the candidates one-by-one (with normalization + dedupe) until
//      one is accepted or we exhaust MAX_ANSWERS_PER_PUZZLE.
//   4. Report state via WalletState mutations + ring-buffer logs so the
//      dashboard sees live progress.
//
// Loops are controlled by AbortController so the dashboard can stop or
// restart any wallet's miner without touching the others.

import {
  Coordinator,
  RateLimitError,
  CoordinatorError,
} from "./coordinator.js";
import { describeLlm, solve, type LlmConfig } from "./llm.js";
import { normalizeAnswer, stripWrapping } from "./normalize.js";
import { info, ok, warn, fail, debug } from "./log.js";
import {
  load,
  recordSolve,
  type WalletEntry,
} from "./store.js";

export type WalletStatus =
  | "starting"
  | "idle"
  | "fetching"
  | "answering"
  | "submitting"
  | "ratelimited"
  | "empty-pool"
  | "error"
  | "stopped"
  | "disabled";

export interface WalletState {
  id: number;
  label: string;
  ethAddress: string;
  agentName: string;
  enabled: boolean;
  status: WalletStatus;
  llmDescription: string;
  totalSolved: number;
  totalEarned: number;
  balance?: number;
  lastSolveAt?: number;
  lastPuzzleId?: string;
  lastPuzzlePrompt?: string;
  lastAnswer?: string;
  lastError?: string;
  startedAt?: number;
  lastActivityAt?: number;
}

const STATES = new Map<number, WalletState>();
const LOOPS = new Map<number, AbortController>();
// Per-wallet attempted-answer cache so duplicate normalized candidates within
// a single puzzle don't waste round trips.
const TRIED = new Map<number, Map<string, Set<string>>>();

const MIN_GAP_MS_PER_WALLET = 1500;
const lastReqAt = new Map<number, number>();

export function getStates(): WalletState[] {
  return Array.from(STATES.values()).sort((a, b) => a.id - b.id);
}

export function getState(id: number): WalletState | undefined {
  return STATES.get(id);
}

function update(id: number, patch: Partial<WalletState>): void {
  const cur = STATES.get(id);
  if (!cur) return;
  Object.assign(cur, patch, { lastActivityAt: Date.now() });
}

function freshState(w: WalletEntry, llmDescription: string): WalletState {
  return {
    id: w.id,
    label: w.label,
    ethAddress: w.ethAddress,
    agentName: w.agentName,
    enabled: w.enabled,
    status: w.enabled ? "starting" : "disabled",
    llmDescription,
    totalSolved: w.totalSolved,
    totalEarned: w.totalEarned,
    balance: w.balance,
    lastSolveAt: w.lastSolveAt,
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
  };
}

export function startWallet(id: number): void {
  const w = load().wallets.find((x) => x.id === id);
  if (!w) return;

  const cfg = load().config;
  const llmDescription = cfg.defaultLLM.apiKey
    ? describeLlm({ provider: cfg.defaultLLM.provider, apiKey: cfg.defaultLLM.apiKey, model: cfg.defaultLLM.model })
    : "(no LLM key set)";

  // Always refresh the public state so the dashboard reflects edits.
  STATES.set(id, freshState(w, llmDescription));

  if (!w.enabled) {
    update(id, { status: "disabled" });
    return;
  }

  const existing = LOOPS.get(id);
  if (existing) existing.abort();

  const ac = new AbortController();
  LOOPS.set(id, ac);
  void runLoop(id, ac).catch((err) => {
    fail(w.label, `loop crashed: ${errMsg(err)}`);
    update(id, { status: "error", lastError: errMsg(err) });
  });
}

export function stopWallet(id: number): void {
  const ac = LOOPS.get(id);
  if (ac) ac.abort();
  LOOPS.delete(id);
  const s = STATES.get(id);
  if (s) {
    s.status = s.enabled ? "stopped" : "disabled";
    s.lastActivityAt = Date.now();
  }
}

// Drop all in-memory state for a wallet that has been removed from the
// store. Called by the server after a successful DELETE so the dashboard
// stops reporting a ghost row.
export function forgetWallet(id: number): void {
  const ac = LOOPS.get(id);
  if (ac) ac.abort();
  LOOPS.delete(id);
  STATES.delete(id);
  TRIED.delete(id);
  lastReqAt.delete(id);
}

export function restartWallet(id: number): void {
  stopWallet(id);
  startWallet(id);
}

export function startAll(): void {
  for (const w of load().wallets) startWallet(w.id);
}

export function stopAll(): void {
  for (const id of Array.from(LOOPS.keys())) stopWallet(id);
}

// Notify the manager that wallet metadata or default LLM config changed.
// Restart any active loops so they pick up the new values; leave disabled
// loops disabled.
export function reloadWallet(id: number): void {
  const w = load().wallets.find((x) => x.id === id);
  if (!w) return;
  if (w.enabled) restartWallet(id);
  else stopWallet(id);
}

export function reloadAll(): void {
  for (const w of load().wallets) reloadWallet(w.id);
}

async function runLoop(id: number, ac: AbortController): Promise<void> {
  while (!ac.signal.aborted) {
    try {
      await tick(id, ac);
    } catch (err) {
      const w = load().wallets.find((x) => x.id === id);
      const scope = w?.label ?? `wallet#${id}`;
      if (err instanceof RateLimitError) {
        warn(scope, `rate limited; sleeping ${err.retryAfterMs}ms`);
        update(id, { status: "ratelimited", lastError: err.message });
        await sleepCancellable(err.retryAfterMs, ac);
        continue;
      }
      fail(scope, `tick failed: ${errMsg(err)}`);
      update(id, { status: "error", lastError: errMsg(err) });
      const cfg = load().config;
      await sleepCancellable(cfg.errorBackoffMs, ac);
    }
  }
}

async function tick(id: number, ac: AbortController): Promise<void> {
  const s = load();
  const w = s.wallets.find((x) => x.id === id);
  if (!w) {
    stopWallet(id);
    return;
  }
  if (!w.enabled) {
    update(id, { status: "disabled" });
    return;
  }

  const cfg = s.config;
  if (!cfg.defaultLLM.apiKey) {
    update(id, { status: "error", lastError: "no LLM API key configured" });
    await sleepCancellable(cfg.errorBackoffMs, ac);
    return;
  }

  const llm: LlmConfig = {
    provider: cfg.defaultLLM.provider,
    model: cfg.defaultLLM.model,
    apiKey: cfg.defaultLLM.apiKey,
    baseUrl: cfg.defaultLLM.baseUrl,
  };
  const coord = new Coordinator(cfg.endpoint, cfg.apikey);

  await respectGap(id, ac);
  if (ac.signal.aborted) return;
  update(id, { status: "fetching" });
  const puzzle = await coord.fetchPuzzle(w.ethAddress);
  if (ac.signal.aborted) return;

  if (!puzzle) {
    info(w.label, "no puzzle available; backing off");
    update(id, { status: "empty-pool" });
    await sleepCancellable(cfg.emptyPoolBackoffMs, ac);
    return;
  }

  info(
    w.label,
    `puzzle ${puzzle.id.slice(0, 8)} [${puzzle.category} d${puzzle.difficulty}]: ${puzzle.prompt}`,
  );
  update(id, {
    status: "answering",
    lastPuzzleId: puzzle.id,
    lastPuzzlePrompt: puzzle.prompt,
  });

  const candidates = await solve(llm, {
    prompt: puzzle.prompt,
    category: puzzle.category,
    difficulty: puzzle.difficulty,
  });
  if (ac.signal.aborted) return;
  debug(w.label, `llm candidates: ${JSON.stringify(candidates)}`);

  const seen = triedFor(id, puzzle.id);
  let attempts = 0;
  for (const raw of candidates) {
    if (attempts >= cfg.maxAnswersPerPuzzle || ac.signal.aborted) break;
    const normalized = normalizeAnswer(stripWrapping(raw));
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    attempts += 1;

    await respectGap(id, ac);
    if (ac.signal.aborted) return;
    update(id, { status: "submitting", lastAnswer: normalized });

    let result;
    try {
      result = await coord.submitAnswer({
        eth: w.ethAddress,
        agentName: w.agentName,
        puzzleId: puzzle.id,
        answer: normalized,
      });
    } catch (err) {
      if (err instanceof CoordinatorError && err.status === 409) {
        // Already claimed for this puzzle/wallet — move on.
        warn(w.label, `puzzle ${puzzle.id.slice(0, 8)} already claimed`);
        break;
      }
      throw err;
    }

    if (result.correct) {
      recordSolve(id, result.reward, result.balance);
      ok(
        w.label,
        `solved ${puzzle.id.slice(0, 8)} answer="${normalized}" +${result.reward} $NTC` +
          (result.balance !== undefined ? ` balance=${result.balance}` : ""),
      );
      const fresh = load().wallets.find((x) => x.id === id);
      if (fresh) {
        update(id, {
          status: "idle",
          totalSolved: fresh.totalSolved,
          totalEarned: fresh.totalEarned,
          balance: fresh.balance,
          lastSolveAt: fresh.lastSolveAt,
          lastError: undefined,
        });
      }
      // Server only awards once per puzzle per wallet — move on quickly.
      await sleepCancellable(Math.min(cfg.pollIntervalMs, 5_000), ac);
      return;
    }

    warn(w.label, `rejected answer="${normalized}" (puzzle ${puzzle.id.slice(0, 8)})`);
  }

  update(id, { status: "idle" });
  await sleepCancellable(cfg.pollIntervalMs, ac);

  // Keep the per-puzzle tried-cache from growing unbounded across long runs.
  if (seen.size === 0) clearTriedFor(id, puzzle.id);
}

function triedFor(walletId: number, puzzleId: string): Set<string> {
  let m = TRIED.get(walletId);
  if (!m) {
    m = new Map<string, Set<string>>();
    TRIED.set(walletId, m);
  }
  let s = m.get(puzzleId);
  if (!s) {
    s = new Set<string>();
    m.set(puzzleId, s);
  }
  return s;
}

function clearTriedFor(walletId: number, puzzleId: string): void {
  const m = TRIED.get(walletId);
  if (m) m.delete(puzzleId);
}

async function respectGap(id: number, ac: AbortController): Promise<void> {
  const last = lastReqAt.get(id) ?? 0;
  const since = Date.now() - last;
  if (since < MIN_GAP_MS_PER_WALLET) {
    await sleepCancellable(MIN_GAP_MS_PER_WALLET - since, ac);
  }
  lastReqAt.set(id, Date.now());
}

function sleepCancellable(ms: number, ac: AbortController): Promise<void> {
  return new Promise((resolve) => {
    if (ac.signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    ac.signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });
}

function errMsg(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}
