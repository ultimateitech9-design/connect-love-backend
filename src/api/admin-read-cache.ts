import { Injectable } from '@nestjs/common';

/** Bounded, process-local read cache. JWT and role guards always run before it.
 * No Redis is configured in this deployment; TTL bounds other-process staleness. */
@Injectable()
export class AdminReadCache {
  private readonly entries = new Map<string, { until: number; value: unknown }>();
  private readonly pending = new Map<string, Promise<unknown>>();
  private revision = 0;

  async get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(key);
    if (hit && hit.until > Date.now()) return hit.value as T;
    const pending = this.pending.get(key);
    if (pending) return pending as Promise<T>;
    const revision = this.revision;
    const work = Promise.resolve().then(load).then(value => {
      if (revision === this.revision) {
        if (this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!);
        this.entries.set(key, { until: Date.now() + ttlMs, value });
      }
      return value;
    }).finally(() => { if (this.pending.get(key) === work) this.pending.delete(key); });
    this.pending.set(key, work);
    return work;
  }

  invalidate(prefix = '') {
    this.revision++;
    for (const key of this.entries.keys()) if (key.startsWith(prefix)) this.entries.delete(key);
    for (const key of this.pending.keys()) if (key.startsWith(prefix)) this.pending.delete(key);
  }
}
