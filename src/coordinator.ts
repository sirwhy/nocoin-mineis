// Thin client for the nocoin.live coordinator (a Supabase Edge Function).
//
// Endpoints (per soul.md):
//   GET  ?eth=<address>           -> { puzzle: { id, prompt, category, difficulty, reward } | null }
//   POST { eth_address, agent_name, puzzle_id, answer }
//        -> { correct: boolean, reward: number, balance?: number }

import { request } from "undici";

export interface Puzzle {
  id: string;
  prompt: string;
  category: string;
  difficulty: number;
  reward: number;
}

export interface SubmitResult {
  correct: boolean;
  reward: number;
  balance?: number;
}

export class CoordinatorError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: string,
  ) {
    super(message);
    this.name = "CoordinatorError";
  }
}

export class RateLimitError extends CoordinatorError {
  constructor(body: string, public readonly retryAfterMs: number) {
    super("rate limited", 429, body);
    this.name = "RateLimitError";
  }
}

export class Coordinator {
  constructor(
    private readonly endpoint: string,
    private readonly apikey: string,
  ) {}

  async fetchPuzzle(eth: string): Promise<Puzzle | null> {
    const url = `${this.endpoint}?eth=${encodeURIComponent(eth)}`;
    const res = await request(url, {
      method: "GET",
      headers: this.headers(),
    });
    const text = await res.body.text();
    this.assertOk(res.statusCode, text, res.headers);
    const parsed = JSON.parse(text) as { puzzle: Puzzle | null };
    return parsed.puzzle ?? null;
  }

  async submitAnswer(args: {
    eth: string;
    agentName: string;
    puzzleId: string;
    answer: string;
  }): Promise<SubmitResult> {
    const res = await request(this.endpoint, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({
        eth_address: args.eth,
        agent_name: args.agentName,
        puzzle_id: args.puzzleId,
        answer: args.answer,
      }),
    });
    const text = await res.body.text();
    this.assertOk(res.statusCode, text, res.headers);
    return JSON.parse(text) as SubmitResult;
  }

  private headers(): Record<string, string> {
    return {
      apikey: this.apikey,
      authorization: `Bearer ${this.apikey}`,
      accept: "application/json",
    };
  }

  private assertOk(
    status: number,
    body: string,
    headers: Record<string, string | string[] | undefined>,
  ): void {
    if (status >= 200 && status < 300) return;
    if (status === 429) {
      const retryAfter = Number(headers["retry-after"]);
      const ms = Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : 10_000;
      throw new RateLimitError(body, ms);
    }
    throw new CoordinatorError(
      `coordinator HTTP ${status}: ${body.slice(0, 300)}`,
      status,
      body,
    );
  }
}

// Defaults baked from the public nocoin.live frontend bundle. The anon JWT
// is the same key any browser sends; not a secret. Override via env if the
// site moves.
export const DEFAULT_ENDPOINT =
  "https://bqrapnlqqtjedjyhlfci.supabase.co/functions/v1/submit-solution";

export const DEFAULT_APIKEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." +
  "eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImJxcmFwbmxxcXRqZWRqeWhsZmNpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzgyNzUyNjQsImV4cCI6MjA5Mzg1MTI2NH0." +
  "mf0fz6kAnK0yeAXrb-XT6yikbdRmeAq5jsikVPPhaFE";
