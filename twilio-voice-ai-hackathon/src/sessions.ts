// Per-session operations state. Every browser page load (judge / tab) sends its own ?session= id, so
// reloading or opening a new tab always starts from a clean slate and simultaneous judges never share
// tickets, escalations or the tool log. Requests without a session id (real Twilio webhooks, /ws, and
// API calls without ?session=) use the shared "default" session.
import { AsyncLocalStorage } from "node:async_hooks";
import { Bus, defaultBus } from "./events.ts";
import { Store, defaultStore } from "./store.ts";

export interface OpsSession {
  id: string;
  store: Store;
  bus: Bus;
  touched: number;
}

export const DEFAULT_SESSION = "default";
const MAX_SESSIONS = 500;
const IDLE_MS = 6 * 60 * 60 * 1000;

const sessions = new Map<string, OpsSession>();
const als = new AsyncLocalStorage<OpsSession>();
const pruneListeners: ((ids: string[]) => void)[] = [];

export function onSessionsPruned(fn: (ids: string[]) => void): void {
  pruneListeners.push(fn);
}

function notePruned(ids: string[]): void {
  if (!ids.length) return;
  for (const fn of pruneListeners) fn(ids);
}

/** Accept only short, safe ids; anything else falls back to the default session. */
export function cleanSessionId(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_SESSION;
  const id = raw.trim();
  if (!id || id === DEFAULT_SESSION) return DEFAULT_SESSION;
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : DEFAULT_SESSION;
}

function defaultOps(): OpsSession {
  let s = sessions.get(DEFAULT_SESSION);
  if (!s) {
    s = { id: DEFAULT_SESSION, store: defaultStore, bus: defaultBus, touched: Date.now() };
    sessions.set(DEFAULT_SESSION, s);
  }
  return s;
}

export function getOps(id: string = DEFAULT_SESSION): OpsSession {
  const key = cleanSessionId(id);
  if (key === DEFAULT_SESSION) return defaultOps();
  let s = sessions.get(key);
  if (!s) {
    s = { id: key, store: new Store(), bus: new Bus(), touched: Date.now() };
    sessions.set(key, s);
    prune();
  }
  s.touched = Date.now();
  return s;
}

export function currentOps(): OpsSession {
  return als.getStore() ?? defaultOps();
}

export function runInSession<T>(ops: OpsSession, fn: () => T): T {
  return als.run(ops, fn);
}

function prune(): void {
  if (sessions.size <= MAX_SESSIONS) return;
  const removed: string[] = [];
  const now = Date.now();
  for (const [k, v] of sessions) {
    if (k !== DEFAULT_SESSION && now - v.touched > IDLE_MS) {
      sessions.delete(k);
      removed.push(k);
    }
  }
  if (sessions.size > MAX_SESSIONS) {
    const ordered = [...sessions.values()].filter((s) => s.id !== DEFAULT_SESSION).sort((a, b) => a.touched - b.touched);
    for (const s of ordered) {
      if (sessions.size <= MAX_SESSIONS) break;
      sessions.delete(s.id);
      removed.push(s.id);
    }
  }
  notePruned(removed);
}

/**
 * Object view whose reads and writes go to the session-specific target. Methods are bound to that
 * target so private fields keep working.
 */
export function sessionView<T extends object>(pick: () => T, fallback: T): T {
  return new Proxy(fallback, {
    get(_t, prop) {
      const target = pick();
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
    set(_t, prop, value) {
      return Reflect.set(pick(), prop, value);
    },
    has(_t, prop) { return Reflect.has(pick(), prop); },
    ownKeys() { return Reflect.ownKeys(pick()); },
    getOwnPropertyDescriptor(_t, prop) {
      const d = Reflect.getOwnPropertyDescriptor(pick(), prop);
      return d ? { ...d, configurable: true } : undefined;
    },
  });
}
