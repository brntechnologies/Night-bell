import { currentOps, sessionView } from "./sessions.ts";

// Tiny in-process event bus that feeds the live dashboard over Server-Sent Events.
export type DashEvent = Record<string, unknown> & { type: string; at?: string; id?: string; seq?: number };

type Listener = (e: DashEvent) => void;

export class Bus {
  private listeners = new Set<Listener>();
  history: DashEvent[] = [];
  actions: DashEvent[] = [];
  epoch = 0;
  private seq = 0;
  private boot = Date.now().toString(36);

  on(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(e: DashEvent): void {
    const seq = ++this.seq;
    const full = { at: new Date().toISOString(), ...e, seq, id: this.boot + "-" + seq, epoch: this.epoch };
    this.history.push(full);
    if (this.history.length > 500) this.history.shift();
    if (full.type === "tool") {
      this.actions.push(full);
      if (this.actions.length > 100) this.actions.shift();
    }
    for (const fn of this.listeners) {
      try { fn(full); } catch { /* a slow dashboard must never break a call */ }
    }
  }

  clear(): void {
    this.history = [];
    this.actions = [];
    this.epoch++;
  }
}

export const defaultBus = new Bus();

/** View that resolves to the event bus of the session currently being handled (see sessions.ts). */
export const bus: Bus = sessionView(() => currentOps().bus, defaultBus);
