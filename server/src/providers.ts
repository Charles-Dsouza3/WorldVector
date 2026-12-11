import type { SourceStatus } from "./types.js";

export class UpstreamError extends Error {
  constructor(readonly status: number, readonly retryMs: number) { super("HTTP " + status); }
}

export async function upstream(url: string, init?: RequestInit, maxRetryMs = 3_600_000): Promise<Response> {
  const res = await fetch(url, { signal: AbortSignal.timeout(12_000), ...init });
  if (!res.ok) {
    const raw = res.headers.get("retry-after");
    const delay = raw === null ? 0 : /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
    throw new UpstreamError(res.status, Math.min(maxRetryMs, Math.max(0, delay || 0)));
  }
  return res;
}

/** Runs a single refresh at a time and retains the last valid snapshot during outages. */
export class PollFeed<T> {
  rows: T[] = [];
  status: SourceStatus = { ok: false, count: 0, lastUpdate: null, note: "Waiting for provider" };
  private failures = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  constructor(readonly name: string, private every: number, private load?: () => Promise<T[]>) {
    if (!load) this.status.note = "Provider is unconfigured";
  }
  start() {
    if (!this.stopped || !this.load) return;
    this.stopped = false;
    const tick = async () => {
      let delay = this.every;
      try {
        const rows = await this.load!();
        if (this.stopped) return;
        this.rows = rows;
        this.failures = 0;
        this.status = { ok: true, count: rows.length, lastUpdate: Date.now() };
      } catch (err) {
        if (this.stopped) return;
        const reason = err instanceof UpstreamError ? err.message : "Unavailable or invalid response";
        delay = Math.max(Math.min(10 * this.every, this.every * 2 ** ++this.failures), err instanceof UpstreamError ? err.retryMs : 0);
        this.status = { ...this.status, ok: false, note: reason };
        console.warn(JSON.stringify({ event: "provider_failure", provider: this.name, reason, retryMs: delay }));
      }
      this.timer = setTimeout(tick, delay);
    };
    void tick();
  }
  stop() { this.stopped = true; clearTimeout(this.timer); }
}
