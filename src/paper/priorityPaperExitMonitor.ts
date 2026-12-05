/**
 * PAPER-only prioritized open-position exit monitor.
 *
 * This scheduler does NOT create positions, choose profiles, change exits,
 * bypass the operator freeze or make network calls itself.
 *
 * The caller supplies a shared rate-limited XRPL/AMM fetcher and existing
 * PaperTrader.checkAllOpenExits.  Designed to decouple exit checks from a
 * 20-40s discovery scan, with non-overlap and bounded poll frequency.
 */
import { PaperTrade } from '../types';

export interface PriorityExitMonitorStats {
  positions: number;
  events: number;
  missingQuotes: number;
  elapsedMs: number;
  completionGapMs: number | null;
  skippedBusy: number;
  completedSweeps: number;
  failures: number;
}

export interface PriorityExitMonitorDeps {
  active: () => boolean;
  openCount: () => number;
  sweep: () => Promise<{ events: PaperTrade[]; missingQuotes: number }>;
  onExit: (trade: PaperTrade) => void;
  onCompleted?: (stats: PriorityExitMonitorStats) => void;
  onFailure?: (error: unknown) => void;
  now?: () => number;
}

export class PriorityPaperExitMonitor {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private skippedBusy = 0;
  private completed = 0;
  private failures = 0;
  private previousCompletion: number | null = null;
  private lastStart = -Infinity;
  private readonly now: () => number;

  constructor(
    private readonly deps: PriorityExitMonitorDeps,
    private readonly intervalMs = 15000,
  ) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 10000)
      throw new Error('Priority PAPER exit interval must be at least 10 seconds');
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Safe to call during a long scan. Never overlaps with another dedicated
   * sweep and never exceeds the chosen request cadence even if triggered
   * manually more than once.
   */
  async tick(): Promise<void> {
    if (this.inFlight) {
      this.skippedBusy++;
      return;
    }
    if (!this.deps.active()) return;
    const positions = this.deps.openCount();
    if (positions <= 0) return; // flat PAPER has zero additional RPC
    const begin = this.now();
    if (begin - this.lastStart < this.intervalMs) return;
    this.lastStart = begin;
    this.inFlight = true;
    try {
      const result = await this.deps.sweep();
      const events = result.events || [];
      for (const event of events) this.deps.onExit(event);
      const completeAt = this.now();
      const completionGapMs = this.previousCompletion === null
        ? null : completeAt-this.previousCompletion;
      this.previousCompletion = completeAt;
      this.completed++;
      this.deps.onCompleted?.({
        positions,events:events.length,
        missingQuotes:Math.max(0,result.missingQuotes||0),
        elapsedMs:Math.max(0,completeAt-begin),completionGapMs,
        skippedBusy:this.skippedBusy,completedSweeps:this.completed,
        failures:this.failures
      });
    } catch(error) {
      this.failures++;
      this.deps.onFailure?.(error);
    } finally {
      this.inFlight=false;
    }
  }
}
