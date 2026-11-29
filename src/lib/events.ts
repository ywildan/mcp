import { EventEmitter } from "node:events";
import { Client } from "pg";
import { lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { events } from "@/db/schema";
import { log } from "./config";
import { parseWakePayload, RateLimiter, type WakeAction } from "./pure";

const NOTIFY_CHANNEL = "agentrelay_wake";

export interface Waiter {
  agentId: string;
  startedAt: number;
  interrupted: string | null;
  /** Set when a wake arrives while the loop is between sleeps, so it is not lost. */
  pendingWake: boolean;
  wake: () => void;
  interrupt: (reason: string) => void;
}

// Process-wide singletons (shared across Next route bundles via globalThis).
interface Shared {
  bus: EventEmitter;
  waiters: Map<string, Waiter>;
  rate: RateLimiter;
  /** 1-hour sliding window used by email signup request/resend limits (5 per email and per IP). */
  signupRate: RateLimiter;
  shuttingDown: boolean;
  shutdownHooked: boolean;
  lastPrune: number;
  notifyStarted: boolean;
  notifyHealthy: boolean;
  notifyClient: Client | null;
  notifyRetry: ReturnType<typeof setTimeout> | null;
  notifyAttempts: number;
}
const g = globalThis as typeof globalThis & { __agentRelay?: Shared };
export const shared: Shared = (g.__agentRelay ??= {
  bus: (() => {
    const b = new EventEmitter();
    b.setMaxListeners(0);
    return b;
  })(),
  waiters: new Map(),
  rate: new RateLimiter(),
  signupRate: new RateLimiter(3600_000),
  shuttingDown: false,
  shutdownHooked: false,
  lastPrune: 0,
  notifyStarted: false,
  notifyHealthy: false,
  notifyClient: null,
  notifyRetry: null,
  notifyAttempts: 0,
});

/**
 * Persist + broadcast a dashboard event (SSE source of truth, supports Last-Event-ID).
 * Events carry the owning workspace so a dashboard stream only ever sees its own tenant.
 */
export async function publish(type: string, payload: Record<string, unknown>, workspaceId?: string) {
  try {
    const wsId = workspaceId ?? null;
    const [row] = await db.insert(events).values({ type, payload, workspaceId: wsId }).returning();
    shared.bus.emit("event", { id: row.id, type, payload, workspaceId: wsId });
    if (Date.now() - shared.lastPrune > 10 * 60_000) {
      shared.lastPrune = Date.now();
      await db.delete(events).where(lt(events.createdAt, sql`now() - interval '1 day'`));
    }
  } catch (e) {
    log("error", "publish_failed", { type, err: String(e) });
  }
}

export function notifyAgent(agentId: string) {
  shared.waiters.get(agentId)?.wake();
}

export function interruptWaiter(agentId: string, reason: string): boolean {
  const w = shared.waiters.get(agentId);
  if (!w) return false;
  w.interrupt(reason);
  return true;
}

export const hasWaiter = (agentId: string) => shared.waiters.has(agentId);
export const activeWaits = () => shared.waiters.size;
export const notifyHealthy = () => shared.notifyHealthy;

/**
 * Wake every process that may be waiting for this agent. The local waiter is woken directly; the
 * Postgres NOTIFY reaches waiters held by other server instances (and costs nothing when alone).
 */
export function notifyAgentCluster(agentId: string) {
  notifyAgent(agentId);
  void pgNotify(agentId, "message");
}

/** Cross-process interrupt for wake/revoke; returns whether a local waiter was interrupted. */
export function interruptWaiterCluster(agentId: string, reason: "wake" | "revoked"): boolean {
  const local = interruptWaiter(agentId, reason);
  void pgNotify(agentId, reason === "wake" ? "wake" : "revoke");
  return local;
}

async function pgNotify(agentId: string, action: WakeAction) {
  try {
    await db.execute(sql`select pg_notify(${NOTIFY_CHANNEL}, ${JSON.stringify({ agentId, action })})`);
  } catch (e) {
    log("warn", "notify_publish_failed", { err: String(e) });
  }
}

/** Start the dedicated LISTEN connection (one per process, shared across route bundles). */
export function startNotifier() {
  if (shared.notifyStarted || !process.env.DATABASE_URL) return;
  shared.notifyStarted = true;
  connectNotifier();
}

function scheduleNotifierReconnect() {
  if (shared.notifyRetry || shared.shuttingDown) return;
  const delay = Math.min(30_000, 1000 * 2 ** Math.min(shared.notifyAttempts++, 5));
  shared.notifyRetry = setTimeout(() => {
    shared.notifyRetry = null;
    connectNotifier();
  }, delay);
  shared.notifyRetry.unref?.();
}

function connectNotifier() {
  if (shared.shuttingDown) return;
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  shared.notifyClient = client;
  client.on("notification", (msg) => {
    const wake = parseWakePayload(msg.payload ?? "");
    if (!wake) return;
    if (wake.action === "message") notifyAgent(wake.agentId);
    else interruptWaiter(wake.agentId, wake.action === "wake" ? "wake" : "revoked");
  });
  client.on("error", (e) => {
    shared.notifyHealthy = false;
    log("warn", "notify_error", { err: String(e) });
  });
  client.on("end", () => {
    shared.notifyHealthy = false;
    if (shared.notifyClient === client) shared.notifyClient = null;
    scheduleNotifierReconnect();
  });
  client
    .connect()
    .then(() => client.query(`LISTEN ${NOTIFY_CHANNEL}`))
    .then(() => {
      shared.notifyHealthy = true;
      shared.notifyAttempts = 0;
      log("info", "notify_listening", { channel: NOTIFY_CHANNEL });
    })
    .catch((e) => {
      shared.notifyHealthy = false;
      log("warn", "notify_connect_failed", { err: String(e) });
      scheduleNotifierReconnect();
      client.end().catch(() => {});
    });
}

/** Graceful shutdown (FR-22f): finish every active wait with `timeout` + "call again". */
export function hookShutdown() {
  if (shared.shutdownHooked) return;
  shared.shutdownHooked = true;
  const handler = () => {
    shared.shuttingDown = true;
    for (const w of shared.waiters.values()) w.interrupt("shutdown");
    shared.notifyClient?.end().catch(() => {});
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.once("SIGTERM", handler);
  process.once("SIGINT", handler);
}
