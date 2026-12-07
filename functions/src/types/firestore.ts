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
 * Stock watch (restock / bulk-discount notifications for store products).
 * Kept in its own documents so the sauna watch (watch/config, watch/state)
 * and this one never read or write each other.
 * ------------------------------------------------------------------ */

/** What is being waited for on a product page. */
export type StockTarget =
  /** One configuration of the product becomes orderable. */
  | {
      type: "variant";
      /** The store's id of that configuration. This is what identifies it. */
      skuId: string;
      /** Its name when it was registered, e.g. "X2D AMS Combo". */
      name: string;
      /** Its SKU code when it was registered. A change is flagged, not fatal. */
      skuCode?: string | null;
    }
  /** A quantity discount applies to everything that can be ordered. */
  | { type: "bulk"; quantity: number; minDiscountPercent: number };

/**
 * One watched item, at stockItems/{id}. Written by the LINE commands, read by
 * the scheduler; the scheduler only ever switches `enabled` off.
 */
export interface StockItemDoc {
  /** Short number the user refers to it by: "1", "2", … */
  id: string;
  /** Which site adapter reads the page, e.g. "bambulab-jp". */
  site: string;
  /** Canonical product page, without query string. */
  url: string;
  productName: string;
  /** Name used in headlines, e.g. "X2D AMS Combo". */
  label: string;
  target: StockTarget;
  /** Variant only: at or under this is "within budget". Absent: any price. */
  maxPriceYen?: number;
  /** Monitoring ends (and the store is left alone) from this moment. */
  deadlineMs?: number;
  /** Minutes between checks (1-60). Default 1. */
  intervalMinutes?: number;
  /**
   * Re-send the notification a few times until the user taps 「確認した」.
   * Off unless switched on: by default one restock is one message.
   */
  remind?: boolean;
  enabled: boolean;
  /** Why monitoring was switched off automatically, e.g. "deadline". */
  endedReason?: string;
  createdAt: number;
  updatedAt: number;
}

/** A notification that has been decided on but not yet confirmed as sent. */
export interface StockPendingNotification {
  /** Sent as X-Line-Retry-Key so a resend cannot be delivered twice. */
  retryKey: string;
  createdAt: number;
  /** Another run may take over sending after this time. */
  leaseUntil: number;
  reason: "restock" | "price_drop" | "reminder";
  /** Whether the price was within budget when the key was created. */
  withinBudget: boolean;
  /** Check time printed in the message; a resend must print the same one. */
  checkedAt: number;
  /** What the message says about the store. A resend must say the same. */
  fingerprint: string;
}

/** Details of a bulk-discount reading, kept for the status card. */
export interface StockBulkSummary {
  totalSkus: number;
  orderableSkus: number;
  qualifyingSkus: number;
  unitPrices: Array<{ unitYen: number; listYen: number }>;
  mixable: boolean;
}

/** Scheduler state of one item, at stockStates/{id}. */
export interface StockStateDoc {
  checkedAt?: number;
  /** Earliest time of the next check; grows while the store keeps failing. */
  nextCheckAt?: number;
  /** Status of the last check: an availability, "deal_on"/"deal_off" or "unknown". */
  lastOutcome?: string;
  /** Reason when the last check was unknown. */
  lastDetail?: string;
  /** The last definite reading. */
  lastKnown?: {
    at: number;
    status: string;
    priceYen: number | null;
    restockEtaMs: number | null;
    bulk?: StockBulkSummary;
  };
  failureStreak?: number;
  failureSince?: number;
  /** The "cannot read the store" warning was sent for the current outage. */
  degradedAlerted?: boolean;
  /**
   * The current availability has been announced. Cleared only by a definite
   * "not available" reading — never by an unknown one.
   */
  announced?: boolean;
  announcedWithinBudget?: boolean;
  pending?: StockPendingNotification;
  lastNotifiedAt?: number;
  /**
   * Follow-ups for the availability that was announced. Exists from the moment
   * the notification is delivered until the availability ends.
   */
  reminder?: {
    /** Reminders delivered so far. */
    sent: number;
    /** Earliest time of the next one. */
    nextAt: number;
    /** Set when the user tapped 「確認した」: no more reminders. */
    acknowledgedAt?: number;
  };
  /** When the last "restock date changed" message was decided. */
  lastEtaAlertAt?: number;
}

/** Shared bookkeeping for on-demand requests from LINE, at stock/meta. */
export interface StockMetaDoc {
  /** Last on-demand page request, to keep taps from hammering a store. */
  lastManualFetchAt?: number;
  /** The product listing last shown, so that 「監視する」 needs no second request. */
  listing?: { url: string; at: number; json: string };
}
