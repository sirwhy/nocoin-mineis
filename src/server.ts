// Express dashboard for the multi-wallet $NOCOIN miner.
//
// REST endpoints:
//   GET    /healthz                         — public liveness probe
//   GET    /api/state                       — config + wallets + live states
//   GET    /api/logs?since=<ts>             — recent log entries
//   POST   /api/wallet                      — { ethAddress, agentName, label? }
//   POST   /api/wallet/bulk                 — { wallets: [...] }
//   PATCH  /api/wallet/:id                  — { ethAddress?, agentName?, label?, enabled? }
//   DELETE /api/wallet/:id                  — remove wallet (and stop its miner)
//   POST   /api/wallet/:id/restart          — restart that wallet's miner
//   POST   /api/wallet/:id/start            — enable + start
//   POST   /api/wallet/:id/stop             — disable + stop
//   POST   /api/llm                         — { provider, model, apiKey } (default LLM)
//   POST   /api/coordinator                 — { endpoint?, apikey? }
//
// Auth: HTTP Basic via DASHBOARD_USER + DASHBOARD_PASS (optional; off if unset).
// Healthcheck is intentionally outside the auth middleware so Railway probes
// can succeed without credentials.

import path from "path";
import express, {
  type Request,
  type Response,
  type NextFunction,
  type RequestHandler,
} from "express";
import basicAuth from "express-basic-auth";
import {
  load,
  save,
  addWallet,
  removeWallet,
  updateWallet,
  setDefaultLLM,
  setEndpoint,
  importFromEnv,
  maskKey,
} from "./store.js";
import {
  getStates,
  startWallet,
  stopWallet,
  restartWallet,
  startAll,
  stopAll,
  reloadAll,
  forgetWallet,
} from "./miner.js";
import { describeLlm, type LlmProvider } from "./llm.js";
import { getRecent, info, ok, warn, fail } from "./log.js";

const PORT = parseInt(process.env.PORT || "3000", 10);
const HOST = process.env.HOST || "0.0.0.0";
const PUBLIC_DIR = path.resolve(process.cwd(), "public");

function makeAuth(): RequestHandler {
  const u = process.env.DASHBOARD_USER || "";
  const p = process.env.DASHBOARD_PASS || "";
  if (!u || !p) {
    return (_req, _res, next) => next();
  }
  return basicAuth({
    users: { [u]: p },
    challenge: true,
    realm: "NoCoin Miner",
  });
}

function asyncH(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

function publicConfig() {
  const s = load();
  return {
    defaultLLM: {
      provider: s.config.defaultLLM.provider,
      model: s.config.defaultLLM.model,
      apiKeyMasked: maskKey(s.config.defaultLLM.apiKey),
      hasKey: !!s.config.defaultLLM.apiKey,
      baseUrl: s.config.defaultLLM.baseUrl,
    },
    endpoint: s.config.endpoint,
    apikeyMasked: maskKey(s.config.apikey),
    pollIntervalMs: s.config.pollIntervalMs,
    errorBackoffMs: s.config.errorBackoffMs,
    emptyPoolBackoffMs: s.config.emptyPoolBackoffMs,
    maxAnswersPerPuzzle: s.config.maxAnswersPerPuzzle,
  };
}

function startServer(): void {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  // Public: healthcheck OUTSIDE auth so Railway probes don't 401.
  app.get("/healthz", (_req, res) => {
    res.json({ ok: true, uptime: process.uptime(), now: Date.now() });
  });

  app.use(makeAuth());
  app.use(express.static(PUBLIC_DIR));

  app.get("/api/state", (_req, res) => {
    res.json({
      config: publicConfig(),
      wallets: load().wallets,
      states: getStates(),
      now: Date.now(),
    });
  });

  app.get("/api/logs", (req, res) => {
    const since = req.query.since
      ? Number.parseInt(String(req.query.since), 10)
      : undefined;
    res.json({ logs: getRecent(300, since), now: Date.now() });
  });

  app.post(
    "/api/wallet",
    asyncH(async (req, res) => {
      const { ethAddress, agentName, label } = req.body ?? {};
      if (typeof ethAddress !== "string" || typeof agentName !== "string") {
        res.status(400).json({ error: "ethAddress and agentName are required strings" });
        return;
      }
      const w = addWallet({ ethAddress, agentName, label });
      ok("system", `added wallet ${w.label} (${w.ethAddress})`);
      startWallet(w.id);
      res.json({ wallet: w });
    }),
  );

  // Bulk-create wallets in one call. Body: { wallets: [{ethAddress, agentName, label?}] }.
  // Returns per-row results so the UI can show which rows failed (e.g. duplicates).
  app.post(
    "/api/wallet/bulk",
    asyncH(async (req, res) => {
      const list = req.body?.wallets;
      if (!Array.isArray(list)) {
        res.status(400).json({ error: "wallets must be an array" });
        return;
      }
      const results: Array<
        | { ok: true; index: number; wallet: ReturnType<typeof addWallet> }
        | { ok: false; index: number; error: string }
      > = [];
      list.forEach((row, index) => {
        try {
          if (
            !row || typeof row.ethAddress !== "string" || typeof row.agentName !== "string"
          ) {
            throw new Error("ethAddress and agentName are required strings");
          }
          const w = addWallet({
            ethAddress: row.ethAddress,
            agentName: row.agentName,
            label: typeof row.label === "string" ? row.label : undefined,
          });
          startWallet(w.id);
          results.push({ ok: true, index, wallet: w });
        } catch (err) {
          results.push({
            ok: false,
            index,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
      const added = results.filter((r) => r.ok).length;
      ok("system", `bulk-add: ${added}/${list.length} wallets added`);
      res.json({ results, added });
    }),
  );

  app.patch(
    "/api/wallet/:id",
    asyncH(async (req, res) => {
      const id = Number.parseInt(String(req.params.id), 10);
      const w = updateWallet(id, req.body ?? {});
      if (!w) {
        res.status(404).json({ error: "wallet not found" });
        return;
      }
      info("system", `updated wallet ${w.label} (${w.ethAddress})`);
      // Restart so the loop picks up new ethAddress / agentName / enabled.
      restartWallet(w.id);
      res.json({ wallet: w });
    }),
  );

  app.delete(
    "/api/wallet/:id",
    asyncH(async (req, res) => {
      const id = Number.parseInt(String(req.params.id), 10);
      forgetWallet(id);
      const removed = removeWallet(id);
      if (!removed) {
        res.status(404).json({ error: "wallet not found" });
        return;
      }
      warn("system", `removed wallet #${id}`);
      res.json({ ok: true });
    }),
  );

  app.post(
    "/api/wallet/:id/restart",
    asyncH(async (req, res) => {
      const id = Number.parseInt(String(req.params.id), 10);
      restartWallet(id);
      res.json({ ok: true });
    }),
  );

  app.post(
    "/api/wallet/:id/start",
    asyncH(async (req, res) => {
      const id = Number.parseInt(String(req.params.id), 10);
      const w = updateWallet(id, { enabled: true });
      if (!w) {
        res.status(404).json({ error: "wallet not found" });
        return;
      }
      startWallet(w.id);
      res.json({ wallet: w });
    }),
  );

  app.post(
    "/api/wallet/:id/stop",
    asyncH(async (req, res) => {
      const id = Number.parseInt(String(req.params.id), 10);
      const w = updateWallet(id, { enabled: false });
      if (!w) {
        res.status(404).json({ error: "wallet not found" });
        return;
      }
      stopWallet(w.id);
      res.json({ wallet: w });
    }),
  );

  app.post(
    "/api/llm",
    asyncH(async (req, res) => {
      const { provider, model, apiKey, baseUrl } = req.body ?? {};
      const validProviders: LlmProvider[] = ["anthropic", "openai", "gemini"];
      const patch: Partial<{
        provider: LlmProvider;
        model: string;
        apiKey: string;
        baseUrl: string;
      }> = {};
      if (typeof provider === "string") {
        if (!validProviders.includes(provider as LlmProvider)) {
          res.status(400).json({ error: `provider must be one of ${validProviders.join(", ")}` });
          return;
        }
        patch.provider = provider as LlmProvider;
      }
      if (typeof model === "string") patch.model = model.trim();
      if (typeof apiKey === "string") patch.apiKey = apiKey.trim();
      if (typeof baseUrl === "string") patch.baseUrl = baseUrl.trim();
      const cfg = setDefaultLLM(patch);
      info(
        "system",
        `LLM config updated: ${describeLlm({ provider: cfg.provider, model: cfg.model, apiKey: cfg.apiKey })} (key=${maskKey(cfg.apiKey)}${cfg.baseUrl ? `, baseUrl=${cfg.baseUrl}` : ""})`,
      );
      reloadAll();
      res.json({ defaultLLM: { ...cfg, apiKey: maskKey(cfg.apiKey), hasKey: !!cfg.apiKey } });
    }),
  );

  app.post(
    "/api/coordinator",
    asyncH(async (req, res) => {
      const { endpoint, apikey } = req.body ?? {};
      const cfg = setEndpoint(
        typeof endpoint === "string" ? endpoint : undefined,
        typeof apikey === "string" ? apikey : undefined,
      );
      info("system", `coordinator updated: ${cfg.endpoint}`);
      reloadAll();
      res.json({ endpoint: cfg.endpoint, apikeyMasked: maskKey(cfg.apikey) });
    }),
  );

  // Catch-all error handler so unhandled rejections in async routes return
  // structured JSON instead of HTML.
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    fail("system", `unhandled error: ${err.message}`);
    res.status(500).json({ error: err.message });
  });

  app.listen(PORT, HOST, () => {
    ok("system", `dashboard listening on http://${HOST}:${PORT}`);
  });
}

function bootstrap(): void {
  // Touch the store (triggers default file creation) and bootstrap wallets
  // from env (idempotent — duplicates are silently skipped).
  load();
  const imported = importFromEnv();
  if (imported > 0) ok("system", `imported ${imported} wallets from env`);

  // Make sure the persisted store is flushed (defaults written) before we
  // start any loops that might write to it concurrently.
  save();

  startServer();
  startAll();

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      warn("system", `received ${sig}, stopping all miners`);
      stopAll();
      process.exit(0);
    });
  }
}

bootstrap();
