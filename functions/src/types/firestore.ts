/**
 * Firestore document types
 */

/** line/target document */
export interface LineTargetDoc {
  userId: string;
  updatedAt: number;
}

/** watch/config document */
export interface WatchConfigDoc {
  enabled: boolean;
  /** Minutes between checks (1-60). Enforced by watchScheduler, default 2. */
  intervalMinutes?: number;
  /** Array of YYYY-MM-DD (e.g. ["2026-08-23", "2026-08-30"]) */
  targetDates?: string[];
  /** Skip checks between 00:00 and 06:00 JST. Defaults to true. */
  nightPause?: boolean;
  updatedAt: number;
}

/** watch/state document */
export interface WatchStateDoc {
  /** True when any monitored slot was open at the last check. */
  has: boolean;
  checkedAt: number;
  lastNotifiedAt?: number;
  /**
   * Slots ("YYYY-MM-DD HH:MM") that were open at the last check and have
   * already been notified. Keyed per slot rather than per date: a day that
   * already has one opening must still notify when another time frees up.
   */
  availableSlots?: string[];
}

/* ------------------------------------------------------------------ *
 * X2D Combo restock watch. Kept in its own documents so the sauna watch
 * (watch/config, watch/state) and this one never read or write each other.
 * ------------------------------------------------------------------ */

/** x2d/config document */
export interface X2dConfigDoc {
  enabled: boolean;
  /** Minutes between checks (1-60). Default 2. */
  intervalMinutes?: number;
  /** Why monitoring was switched off automatically, e.g. "deadline". */
  endedReason?: string;
  updatedAt: number;
}

/** A restock notification that has been decided on but not yet confirmed sent. */
export interface X2dPendingNotification {
  /** Sent as X-Line-Retry-Key so a retried push cannot be delivered twice. */
  retryKey: string;
  createdAt: number;
  /** Another run is sending until this time; 0 once that attempt failed. */
  leaseUntil: number;
  reason: "restock" | "price_drop";
  /** Whether the price was within budget when the key was created. */
  withinBudget: boolean;
  /**
   * LINE requires a retried request to be identical to the original. The
   * message is rebuilt from the observation plus this timestamp, and the key
   * is only reused while `fingerprint` (what the message says) is unchanged.
   */
  checkedAt: number;
  fingerprint: string;
}

/** x2d/state document */
export interface X2dStateDoc {
  /** When the last check was attempted. */
  checkedAt?: number;
  /** Earliest time of the next check (interval, or backoff after a failure). */
  nextCheckAt?: number;
  /** Result of the last attempt: an availability, or "unknown". */
  lastOutcome?: string;
  /** Human-readable reason when the last attempt was "unknown". */
  lastDetail?: string;
  /** The last definite reading. */
  lastKnown?: {
    at: number;
    availability: string;
    priceYen: number | null;
    skuId: string;
    skuCode: string | null;
    restockEtaMs: number | null;
    shipEtdMs: number | null;
  };
  /** Consecutive attempts that ended "unknown". */
  failureStreak?: number;
  /** When the current run of "unknown" began. */
  failureSince?: number;
  /** Whether the user was told that checks keep failing (once per run). */
  degradedAlerted?: boolean;
  /**
   * True once the current availability has been announced. Only a definite
   * "not orderable" reading clears it; "unknown" leaves it alone.
   */
  announced?: boolean;
  /** True once an in-budget price has been announced for this availability. */
  announcedWithinBudget?: boolean;
  pending?: X2dPendingNotification;
  lastNotifiedAt?: number;
}
