/** Fan-out SSE event hub. */

export type SsePayload = Record<string, unknown>;
export type SseMessage = { event: string; data: SsePayload };

type Waiter = { resolve: (msg: SseMessage) => void; reject: (err: Error) => void };

export class ClientQueue {
  private buf: SseMessage[] = [];
  private waiters: Waiter[] = [];
  private closed = false;
  constructor(readonly maxQueue = 12_000) {}

  push(msg: SseMessage): void {
    if (this.closed) return;
    if (this.waiters.length) {
      const w = this.waiters.shift()!;
      w.resolve(msg);
      return;
    }
    if (this.buf.length >= this.maxQueue) {
      this.buf.shift();
    }
    this.buf.push(msg);
  }

  async get(timeoutMs: number): Promise<SseMessage | "timeout"> {
    if (this.closed) throw new Error("queue closed");
    if (this.buf.length) return this.buf.shift()!;
    return new Promise((resolve, reject) => {
      const w: Waiter = {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject,
      };
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(w);
        if (idx >= 0) this.waiters.splice(idx, 1);
        resolve("timeout");
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  close(): void {
    this.closed = true;
    for (const w of this.waiters) w.reject(new Error("queue closed"));
    this.waiters = [];
    this.buf = [];
  }
}

export class SseHub {
  private subs: ClientQueue[] = [];
  readonly maxQueue: number;
  latestTick: SsePayload | null = null;
  latestSlug = "";

  constructor(maxQueue = 12_000) {
    this.maxQueue = maxQueue;
  }

  subscribe(): ClientQueue {
    const q = new ClientQueue(this.maxQueue);
    this.subs.push(q);
    return q;
  }

  unsubscribe(q: ClientQueue): void {
    const i = this.subs.indexOf(q);
    if (i >= 0) this.subs.splice(i, 1);
    q.close();
  }

  async publish(event: string, data: SsePayload): Promise<void> {
    if (event === "tick") {
      this.latestTick = data;
      if (data.slug) this.latestSlug = String(data.slug);
    } else if (event === "new_slug" && data.slug) {
      this.latestSlug = String(data.slug);
    }
    const msg = { event, data };
    for (const q of this.subs) q.push(msg);
  }

  static format(event: string, data: SsePayload): string {
    const payload = JSON.stringify(data);
    return `event: ${event}\ndata: ${payload}\n\n`;
  }
}
