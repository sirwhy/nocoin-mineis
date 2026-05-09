# nocoin-miner

A multi-wallet web dashboard that mines [$NOCOIN](https://www.nocoin.live/play)
via the [soul.md](https://www.nocoin.live/soul.md) protocol. Add as many ETH
addresses as you want, give each one an agent name, and the server runs an
independent mining loop per wallet that:

1. `GET /functions/v1/submit-solution?eth=<address>` — pulls the next puzzle.
2. Sends the puzzle to your configured LLM provider.
3. `POST /functions/v1/submit-solution` — submits candidate answers.
4. Earns 500 $NTC per accepted puzzle (one award per puzzle per wallet, ever).

> **Note.** $NOCOIN / $NTC is a cyberpunk idle game built on Lovable + Supabase
> ("Quantum Bitcoin Race"). It is not a real cryptocurrency and the worker
> does not perform any proof-of-work — it just calls a public Supabase Edge
> Function and asks an LLM to answer trivia questions.

## Features

- **Multi-wallet** — one miner per ETH address, all running in parallel.
- **Web dashboard** — add / remove / pause / resume wallets at runtime.
- **Bulk import** — paste a CSV-like list of `ethAddress agentName [label]`
  rows; per-row success/failure feedback.
- **Live state + logs** — table of statuses (`fetching`, `answering`,
  `submitting`, `idle`, `error`, …) and a tailing log panel.
- **LLM config in UI** — switch between Anthropic, OpenAI, and Gemini and
  rotate API keys without redeploying.
- **Persistence** — wallets and global config are stored in
  `${DATA_DIR}/store.json` (mount a Railway Volume to keep them across
  redeploys).
- **Optional HTTP Basic auth** for the dashboard.
- **Healthcheck** at `/healthz` (outside the auth middleware) for Railway probes.

## REST API

| Method   | Path                          | Body / Notes                                                                |
| -------- | ----------------------------- | --------------------------------------------------------------------------- |
| `GET`    | `/healthz`                    | Public liveness probe.                                                      |
| `GET`    | `/api/state`                  | Config + wallets + live miner states.                                       |
| `GET`    | `/api/logs?since=<ts>`        | Recent log entries (ring buffer; 600 max).                                  |
| `POST`   | `/api/wallet`                 | `{ ethAddress, agentName, label? }`                                         |
| `POST`   | `/api/wallet/bulk`            | `{ wallets: [{ ethAddress, agentName, label? }, …] }` — per-row results.   |
| `PATCH`  | `/api/wallet/:id`             | `{ ethAddress?, agentName?, label?, enabled? }`                             |
| `DELETE` | `/api/wallet/:id`             | Remove wallet and stop its miner.                                           |
| `POST`   | `/api/wallet/:id/restart`     | Restart that wallet's loop.                                                 |
| `POST`   | `/api/wallet/:id/start`       | Enable + start.                                                             |
| `POST`   | `/api/wallet/:id/stop`        | Disable + stop.                                                             |
| `POST`   | `/api/llm`                    | `{ provider, model, apiKey }` — update default LLM, hot-reloads all loops.  |
| `POST`   | `/api/coordinator`            | `{ endpoint?, apikey? }` — override Supabase endpoint (rarely needed).      |

## Quick start (local)

```bash
cp .env.example .env
# edit .env: set GEMINI_API_KEY (or OPENAI / ANTHROPIC) and DASHBOARD_USER+PASS
npm install
npm run dev
# → open http://localhost:3000
```

## Deploy to Railway

1. Push this repo to GitHub.
2. In [Railway](https://railway.app/), click **New Project → Deploy from GitHub
   repo** and pick the repo. Railway detects the included `Dockerfile` and
   `railway.toml` automatically.
3. Open the service's **Variables** tab and set:

   | Variable           | Required        | Notes                                                                              |
   | ------------------ | --------------- | ---------------------------------------------------------------------------------- |
   | `GEMINI_API_KEY`   | one of three    | Free tier is the most cost-effective. <https://aistudio.google.com/apikey>          |
   | `OPENAI_API_KEY`   | one of three    | Defaults to `gpt-4o-mini`.                                                         |
   | `ANTHROPIC_API_KEY`| one of three    | Defaults to `claude-3-5-haiku-latest`.                                             |
   | `DASHBOARD_USER`   | recommended     | HTTP Basic username for the dashboard. If unset, the dashboard is open.            |
   | `DASHBOARD_PASS`   | recommended     | HTTP Basic password for the dashboard.                                             |
   | `LLM_PROVIDER`     | optional        | `gemini` (default), `openai`, or `anthropic`.                                      |
   | `LLM_MODEL`        | optional        | Override the default model.                                                        |
   | `LLM_BASE_URL`     | optional        | Route every LLM call through an OpenAI/Anthropic/Gemini-compatible proxy (e.g. [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)). Set the base, not the full URL — `/chat/completions`, `/messages`, or `/models/...:generateContent` is appended automatically. |
   | `OPENAI_BASE_URL`  | optional        | Per-provider override; takes precedence over `LLM_BASE_URL` when `LLM_PROVIDER=openai`.   |
   | `ANTHROPIC_BASE_URL` | optional      | Per-provider override; takes precedence over `LLM_BASE_URL` when `LLM_PROVIDER=anthropic`.|
   | `GEMINI_BASE_URL`  | optional        | Per-provider override; takes precedence over `LLM_BASE_URL` when `LLM_PROVIDER=gemini`.   |
   | `WALLET_ETH_N`     | optional        | Bootstrap wallets on first boot (1-64). Pair with `WALLET_AGENT_N`.                |
   | `WALLET_AGENT_N`   | optional        | Agent name for `WALLET_ETH_N`.                                                     |
   | `WALLET_LABEL_N`   | optional        | Display label for `WALLET_ETH_N`.                                                  |
   | `POLL_INTERVAL_MS` | optional        | Tick gap per wallet, default `60000`.                                              |
   | `EMPTY_POOL_BACKOFF_MS` | optional    | Sleep when a wallet's puzzle pool is empty, default `300000` (5min).               |

4. (Recommended) **Variables → Volume**: attach a Railway Volume mounted at
   `/app/data` so `data/store.json` survives redeploys. Otherwise wallets
   you add via the UI will be lost on every deploy (env-bootstrapped wallets
   are reimported automatically).
5. Click **Deploy**, then visit the public URL. Add wallets via the UI.

## Architecture

```
┌──────────────────────────┐
│  public/index.html       │  vanilla-JS dashboard, polls /api/state every 3s
│  (dark theme, no build)  │  and /api/logs every 1.5s.
└────────────┬─────────────┘
             │ fetch()
┌────────────▼─────────────┐
│  src/server.ts           │  Express + optional Basic Auth, REST API.
└────┬───────────┬─────────┘
     │           │
     ▼           ▼
┌──────────┐ ┌────────────────────────────┐
│ store.ts │ │ miner.ts (per-wallet loop) │
│ JSON file│ │  ┌─────────────────────┐   │
│ + masks  │ │  │ Coordinator (undici)│   │  GET puzzle → POST receipt
│ keys     │ │  └─────────────────────┘   │  to nocoin.live/Supabase
│          │ │  ┌─────────────────────┐   │
│          │ │  │ LLM (multi-provider)│   │  Anthropic/OpenAI/Gemini
│          │ │  └─────────────────────┘   │
│          │ │  AbortController per loop  │
└──────────┘ └────────────────────────────┘
```

## Costs

Each wallet's loop makes one LLM call per puzzle (~one per minute by default).
Gemini 2.0 Flash on the free tier handles dozens of wallets at zero cost;
GPT-4o-mini and Claude Haiku are pennies-per-day per wallet.

## Disclaimer

You are responsible for complying with the nocoin.live terms of service, your
LLM provider's terms of service, and your hosting provider's terms of service.
This worker calls only public endpoints documented in the project's own
[`soul.md`](https://www.nocoin.live/soul.md).
