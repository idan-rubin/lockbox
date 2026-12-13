import type { Clock } from '../clock.js';

const WINDOW_MS = 60_000;

export interface AuthFailureLimits {
  /** Audit rows one client address may cause in a minute. */
  rowsPerMinute?: number;
  /** Addresses tracked at once; the one tracked longest is forgotten first. */
  maxAddresses?: number;
  /** Audit rows all client addresses together may cause in a minute. */
  processRowsPerMinute?: number;
}

/**
 * Bounds the audit rows that callers without accepted credentials can cause: the rows of
 * failed authentication, and those of reveals with a token that names no tenant. One fixed
 * window a minute for all addresses together bounds what this process writes for both kinds,
 * however many addresses the callers use. Failed authentication also has one fixed window a
 * minute for each client address, so one address cannot use up the budget of all. Both are
 * held in memory by this process: every replica writes up to its own budget.
 */
export class AuthFailureLimiter {
  /** Failures seen since the process started. */
  total = 0;
  /** Failures that were over a budget, so logged but not written as a row. */
  unrecorded = 0;

  private readonly windows = new Map<string, { startedAt: number; rows: number }>();
  private readonly shared = { startedAt: Number.NEGATIVE_INFINITY, rows: 0 };
  private readonly rowsPerMinute: number;
  private readonly maxAddresses: number;
  private readonly processRowsPerMinute: number;

  constructor(
    private readonly clock: Clock,
    limits: AuthFailureLimits = {},
  ) {
    this.rowsPerMinute = limits.rowsPerMinute ?? 20;
    this.maxAddresses = limits.maxAddresses ?? 10_000;
    this.processRowsPerMinute = limits.processRowsPerMinute ?? 600;
  }

  get tracked(): number {
    return this.windows.size;
  }

  /**
   * Counts one failed authentication and says whether its audit row may be written. A failure
   * with credentials this vault issued uses the budget of its address only.
   */
  allowRow(address: string, knownCredential = false): boolean {
    this.total += 1;
    const now = this.clock().getTime();
    let window = this.windows.get(address);
    if (!window || now - window.startedAt >= WINDOW_MS) {
      // Removing before adding keeps the map in the order the windows started.
      this.windows.delete(address);
      if (this.windows.size >= this.maxAddresses) {
        const oldest = this.windows.keys().next();
        if (!oldest.done) this.windows.delete(oldest.value);
      }
      window = { startedAt: now, rows: 0 };
      this.windows.set(address, window);
    }
    if (window.rows >= this.rowsPerMinute || (!knownCredential && !this.takeSharedRow(now))) {
      this.unrecorded += 1;
      return false;
    }
    window.rows += 1;
    return true;
  }

  /**
   * Counts one failure that has no budget for its address, because the request limit already
   * bounds it there, and says whether its audit row may be written.
   */
  allowSharedRow(): boolean {
    this.total += 1;
    if (!this.takeSharedRow(this.clock().getTime())) {
      this.unrecorded += 1;
      return false;
    }
    return true;
  }

  private takeSharedRow(now: number): boolean {
    if (now - this.shared.startedAt >= WINDOW_MS) {
      this.shared.startedAt = now;
      this.shared.rows = 0;
    }
    if (this.shared.rows >= this.processRowsPerMinute) return false;
    this.shared.rows += 1;
    return true;
  }
}
