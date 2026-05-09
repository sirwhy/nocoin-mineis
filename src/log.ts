// Ring-buffer logger that mirrors to stdout + memory (for /api/logs streaming).

export type LogLevel = "info" | "ok" | "warn" | "error" | "debug";

export interface LogEntry {
  ts: number;
  level: LogLevel;
  scope: string; // wallet label or "system"
  msg: string;
}

const BUF: LogEntry[] = [];
const BUF_MAX = 600;

const COLORS: Record<LogLevel, string> = {
  info: "\x1b[34m",
  ok: "\x1b[32m",
  warn: "\x1b[33m",
  error: "\x1b[31m",
  debug: "\x1b[90m",
};
const RESET = "\x1b[0m";
const ICONS: Record<LogLevel, string> = {
  info: "i", ok: "+", warn: "!", error: "x", debug: ".",
};

export function log(scope: string, level: LogLevel, msg: string): void {
  const e: LogEntry = { ts: Date.now(), level, scope, msg };
  BUF.push(e);
  while (BUF.length > BUF_MAX) BUF.shift();
  const stamp = new Date(e.ts).toISOString().replace("T", " ").slice(0, 19);
  const stream = level === "error" ? process.stderr : process.stdout;
  stream.write(`${COLORS[level]}[${stamp}] ${ICONS[level]} [${scope}]${RESET} ${msg}\n`);
}

export const info = (s: string, m: string) => log(s, "info", m);
export const ok = (s: string, m: string) => log(s, "ok", m);
export const warn = (s: string, m: string) => log(s, "warn", m);
export const fail = (s: string, m: string) => log(s, "error", m);
export const debug = (s: string, m: string) => {
  if (process.env.DEBUG) log(s, "debug", m);
};

export function getRecent(n: number = 200, sinceTs?: number): LogEntry[] {
  if (sinceTs !== undefined) return BUF.filter((e) => e.ts > sinceTs);
  return BUF.slice(-n);
}
