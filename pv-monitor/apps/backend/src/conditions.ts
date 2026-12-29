/**
 * Turns a per-sample boolean ("is this condition active?") into incident phases:
 * exactly one `onset`, periodic `reminder`s while it lasts, and one `recovered` with the duration.
 * This is what keeps a 1 msg/s over-temperature from flooding the audit log.
 */
export type Phase = "onset" | "reminder" | "recovered";
export interface OpenCondition {
  since: number;
  lastEmit: number;
  clear: number;
  reminders: number;
  alertId?: number;
  correlationId?: string;
}
export interface TrackOptions {
  reminderMs: number;
  onsetSamples?: number;
  clearSamples?: number;
}
export interface PhaseEvent {
  phase: Phase;
  durationMs: number;
  state: OpenCondition;
  at: number;
}

export class ConditionTracker {
  private open = new Map<string, OpenCondition>();
  private pending = new Map<string, number>();

  observe(key: string, active: boolean, now: number, o: TrackOptions): PhaseEvent | null {
    const st = this.open.get(key);
    if (active) {
      if (!st) {
        const n = (this.pending.get(key) ?? 0) + 1;
        if (n < (o.onsetSamples ?? 1)) {
          this.pending.set(key, n);
          return null;
        }
        this.pending.delete(key);
        const state: OpenCondition = { since: now, lastEmit: now, clear: 0, reminders: 0 };
        this.open.set(key, state);
        return { phase: "onset", durationMs: 0, state, at: now };
      }
      st.clear = 0;
      if (now - st.lastEmit >= o.reminderMs) {
        st.lastEmit = now;
        st.reminders++;
        return { phase: "reminder", durationMs: now - st.since, state: st, at: now };
      }
      return null;
    }
    this.pending.delete(key);
    if (!st) return null;
    st.clear++;
    if (st.clear < (o.clearSamples ?? 1)) return null;
    this.open.delete(key);
    return { phase: "recovered", durationMs: now - st.since, state: st, at: now };
  }

  isOpen(key: string) {
    return this.open.has(key);
  }
  /** Re-opens an incident known from the database (after a restart) so it continues instead of being duplicated. */
  restore(key: string, state: OpenCondition) {
    if (!this.open.has(key)) this.open.set(key, state);
  }
  get(key: string) {
    return this.open.get(key);
  }
  keys() {
    return [...this.open.keys()];
  }
}

/** One-shot events with a cooldown (e.g. a sudden power drop). */
export class Cooldown {
  private last = new Map<string, number>();
  ready(key: string, now: number, cooldownMs: number) {
    const l = this.last.get(key);
    if (l !== undefined && now - l < cooldownMs) return false;
    this.last.set(key, now);
    return true;
  }
}
