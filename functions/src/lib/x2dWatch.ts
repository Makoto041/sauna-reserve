/**
 * Decision logic and orchestration for the X2D Combo restock watch.
 *
 * The rules, in one place:
 *
 * - Notify once when the Combo is orderable and that has not been announced
 *   yet — including on the very first check.
 * - Stay quiet while the same availability lasts. The one exception is opt-in:
 *   with reminders switched on, the message is repeated a few times until the
 *   user taps 「確認した」, so a notification that arrives at 3 a.m. is not
 *   simply slept through.
 * - Only a definite "not orderable" reading ends an availability. "Unknown"
 *   (timeout, block, unrecognised page) changes nothing, so an outage in the
 *   middle of a restock cannot cause a second notification.
 * - A notification counts as sent only after LINE accepted it. A failed push
 *   is retried on the next check as the identical message with the same retry
 *   key, so a push that timed out but was in fact delivered is not delivered
 *   again.
 * - Two overlapping runs cannot both send: the decision to notify takes a
 *   short lease inside a transaction.
 *
 * Load on the store is bounded by construction: at most one product-page
 * request per minute (the scheduler's tick), one extra request every 30
 * minutes for the filament page, no retries inside a tick, longer pauses
 * after every failure, and nothing at all after the deadline.
 *
 * The state transitions are pure functions; `runX2dCheck` wires them to
 * injected I/O so the whole flow is testable without Firestore or LINE.
 */

import type {
  LineMessage,
  X2dConfigDoc,
  X2dFilamentSummary,
  X2dStateDoc,
} from "../types/index.js";
import type { FilamentObservation } from "./x2dFilament.js";
import { X2D_TARGET, type X2dKnown, type X2dObservation } from "./x2dPage.js";

/** One check a minute: the scheduler's own granularity, and the ceiling. */
export const X2D_DEFAULT_INTERVAL_MINUTES = 1;
export const X2D_MIN_INTERVAL_MINUTES = 1;
export const X2D_MAX_INTERVAL_MINUTES = 60;

/** Scheduler ticks jitter by a few seconds; without slack 2 minutes becomes 3. */
const TICK_SLACK_MS = 20_000;
/** Longest pause between attempts while the store keeps failing. */
const MAX_BACKOFF_MS = 30 * 60_000;
/** How long a run may hold the right to send before another may take over. */
const NOTIFY_LEASE_MS = 90_000;
/** LINE remembers a retry key for 24 hours; renew a little before that. */
const RETRY_KEY_TTL_MS = 23 * 60 * 60_000;
/** Tell the user once when nothing could be read for this long. */
export const DEGRADED_AFTER_MS = 15 * 60_000;

/** Reminders (opt-in): how many, and how far apart. */
export const MAX_REMINDERS = 3;
export const REMINDER_INTERVAL_MS = 3 * 60_000;

/** The filament page is context, not the target: look at it twice an hour. */
export const FILAMENT_CHECK_INTERVAL_MS = 30 * 60_000;

/**
 * At most one "restock date changed" message in this long, in case the store
 * serves alternating values (e.g. from differently aged caches).
 */
export const ETA_ALERT_MIN_GAP_MS = 30 * 60_000;

/** Minimum gap between on-demand checks requested from LINE. */
export const MANUAL_CHECK_COOLDOWN_MS = 30_000;

export function clampX2dInterval(minutes: number | undefined): number {
  if (minutes === undefined || !Number.isFinite(minutes)) {
    return X2D_DEFAULT_INTERVAL_MINUTES;
  }
  return Math.min(
    X2D_MAX_INTERVAL_MINUTES,
    Math.max(X2D_MIN_INTERVAL_MINUTES, Math.round(minutes))
  );
}

/** Whether an observation means "an order can be placed right now". */
export function isOrderable(observation: X2dObservation): boolean {
  return (
    observation.kind === "known" &&
    (observation.availability === "orderable" ||
      observation.availability === "preorder")
  );
}

/** Whether a known price is at or under the user's limit. */
export function isWithinBudget(observation: X2dKnown): boolean {
  return (
    observation.priceYen !== null &&
    observation.priceYen <= X2D_TARGET.maxPriceYen
  );
}

/**
 * Pause before the next attempt after `streak` consecutive failures.
 * Doubles from the normal interval, and never undercuts a Retry-After.
 */
export function backoffMs(
  streak: number,
  intervalMs: number,
  retryAfterMs?: number
): number {
  const exponential = Math.min(
    MAX_BACKOFF_MS,
    intervalMs * 2 ** Math.min(Math.max(streak, 1), 10)
  );
  return Math.max(exponential, retryAfterMs ?? 0);
}

/* ------------------------------------------------------------------ *
 * State transitions (pure)
 * ------------------------------------------------------------------ */

type Transition<T> = { state: X2dStateDoc; result: T };

/**
 * Claims this tick. Writing `nextCheckAt` before any slow work means a second
 * run started for the same tick sees the claim and leaves.
 */
export function claimTick(
  state: X2dStateDoc,
  now: number,
  intervalMs: number
): Transition<boolean> {
  if (now + TICK_SLACK_MS < (state.nextCheckAt ?? 0)) {
    return { state, result: false };
  }
  return { state: { ...state, nextCheckAt: now + intervalMs }, result: true };
}

export type NotifyReason = "restock" | "price_drop" | "reminder";

export interface NotifyDecision {
  retryKey: string;
  reason: NotifyReason;
  /** The check time to print: that of the first attempt when retrying. */
  checkedAt: number;
  /** For a reminder: which one this is (1-based). */
  reminderNumber?: number;
}

export interface ObservationOutcome {
  notify: NotifyDecision | null;
  /** True when the user should be told that checks keep failing. */
  alertDegraded: boolean;
  /** Set when the announced restock date moved while still sold out. */
  etaChange: { from: number | null; to: number | null } | null;
  /** The latest filament reading, to show alongside a notification. */
  filament: X2dFilamentSummary | null;
}

export interface ObservationOptions {
  intervalMs: number;
  /** Whether reminders are switched on. */
  remind: boolean;
}

/**
 * Everything the notification says about the store. Two observations with the
 * same fingerprint produce the same message.
 */
export function notificationFingerprint(observation: X2dKnown): string {
  return JSON.stringify([
    observation.availability,
    observation.priceYen,
    observation.taxIncluded,
    observation.skuCode,
    observation.shipEtdMs,
    observation.preorderLabel,
    observation.shippingNote,
    observation.link.url,
    observation.warnings,
  ]);
}

/**
 * Folds one observation into the state and decides whether to notify.
 *
 * @param newRetryKey - Supplies a UUID when a new notification is started
 */
export function applyObservation(
  state: X2dStateDoc,
  observation: X2dObservation,
  now: number,
  options: ObservationOptions,
  newRetryKey: () => string
): Transition<ObservationOutcome> {
  const { intervalMs } = options;
  const filament = state.filament?.summary ?? null;
  const quiet: ObservationOutcome = {
    notify: null,
    alertDegraded: false,
    etaChange: null,
    filament,
  };

  if (observation.kind === "unknown") {
    const failureStreak = (state.failureStreak ?? 0) + 1;
    const failureSince = state.failureSince ?? now;
    return {
      state: {
        ...state,
        checkedAt: now,
        nextCheckAt:
          now + backoffMs(failureStreak, intervalMs, observation.retryAfterMs),
        lastOutcome: "unknown",
        lastDetail: `${observation.reason}: ${observation.detail}`.slice(0, 300),
        failureStreak,
        failureSince,
        // announced / pending / reminder are deliberately untouched.
      },
      result: {
        ...quiet,
        alertDegraded:
          !state.degradedAlerted && now - failureSince >= DEGRADED_AFTER_MS,
      },
    };
  }

  const next: X2dStateDoc = {
    ...state,
    checkedAt: now,
    nextCheckAt: now + intervalMs,
    lastOutcome: observation.availability,
    lastKnown: {
      at: now,
      availability: observation.availability,
      priceYen: observation.priceYen,
      skuId: observation.skuId,
      skuCode: observation.skuCode,
      restockEtaMs: observation.restockEtaMs,
      shipEtdMs: observation.shipEtdMs,
    },
    failureStreak: 0,
  };
  delete next.lastDetail;
  delete next.failureSince;
  delete next.degradedAlerted;

  if (!isOrderable(observation)) {
    // The availability is over. Whatever was announced, or was still waiting
    // to be, no longer applies; the next opening is a new one.
    next.announced = false;
    next.announcedWithinBudget = false;
    delete next.pending;
    delete next.reminder;

    // A moved restock date is the earliest hint that stock is on its way.
    const previous = state.lastKnown;
    const etaChange =
      observation.availability === "sold_out" &&
      previous?.availability === "sold_out" &&
      previous.restockEtaMs !== observation.restockEtaMs &&
      now - (state.lastEtaAlertAt ?? 0) >= ETA_ALERT_MIN_GAP_MS
        ? { from: previous.restockEtaMs, to: observation.restockEtaMs }
        : null;
    if (etaChange) {
      next.lastEtaAlertAt = now;
    }
    return { state: next, result: { ...quiet, etaChange } };
  }

  const withinBudget = isWithinBudget(observation);
  const reminder = state.reminder;
  const reminderDue =
    options.remind &&
    withinBudget &&
    reminder !== undefined &&
    reminder.acknowledgedAt === undefined &&
    reminder.sent < MAX_REMINDERS &&
    now >= reminder.nextAt;
  const reason: NotifyReason | null = !state.announced
    ? "restock"
    : withinBudget && !state.announcedWithinBudget
      ? "price_drop"
      : reminderDue
        ? "reminder"
        : null;
  if (reason === null) {
    delete next.pending;
    return { state: next, result: quiet };
  }

  const pending = state.pending;
  if (pending && pending.leaseUntil > now) {
    // Another run is in the middle of sending this.
    return { state: next, result: quiet };
  }
  // A retry key stands for one exact message. Reuse it only to resend that
  // message; if what there is to say has changed, it is a new message.
  const reminderNumber =
    reason === "reminder" ? (reminder?.sent ?? 0) + 1 : undefined;
  const fingerprint =
    notificationFingerprint(observation) +
    (reminderNumber ? `#reminder${reminderNumber}` : "");
  const reusable =
    pending !== undefined &&
    pending.reason === reason &&
    pending.fingerprint === fingerprint &&
    now - pending.createdAt < RETRY_KEY_TTL_MS;
  next.pending = reusable
    ? { ...pending, leaseUntil: now + NOTIFY_LEASE_MS }
    : {
        retryKey: newRetryKey(),
        createdAt: now,
        leaseUntil: now + NOTIFY_LEASE_MS,
        reason,
        withinBudget,
        checkedAt: now,
        fingerprint,
      };
  return {
    state: next,
    result: {
      ...quiet,
      notify: {
        retryKey: next.pending.retryKey,
        reason,
        checkedAt: next.pending.checkedAt,
        ...(reminderNumber ? { reminderNumber } : {}),
      },
    },
  };
}

export type PushResult =
  /** LINE accepted this request. */
  | "delivered"
  /** LINE had already accepted this retry key: an earlier attempt got through. */
  | "duplicate"
  | "failed";

/** Records how the push for `retryKey` ended. */
export function completeNotification(
  state: X2dStateDoc,
  retryKey: string,
  result: PushResult,
  withinBudgetNow: boolean,
  now: number
): Transition<void> {
  const pending = state.pending;
  if (!pending || pending.retryKey !== retryKey) {
    return { state, result: undefined }; // Superseded meanwhile.
  }
  if (result === "failed") {
    // Keep the key: the next check retries with it.
    return {
      state: { ...state, pending: { ...pending, leaseUntil: 0 } },
      result: undefined,
    };
  }

  const next: X2dStateDoc = { ...state, lastNotifiedAt: now };
  delete next.pending;
  if (pending.reason === "reminder") {
    next.reminder = {
      ...(state.reminder ?? { sent: 0, nextAt: 0 }),
      sent: (state.reminder?.sent ?? 0) + 1,
      nextAt: now + REMINDER_INTERVAL_MS,
    };
    return { state: next, result: undefined };
  }
  next.announced = true;
  // A duplicate means the user holds the message from the first attempt,
  // so what they were told about the price is what was true back then.
  next.announcedWithinBudget =
    result === "delivered" ? withinBudgetNow : pending.withinBudget;
  // Fresh news restarts the follow-ups.
  next.reminder = { sent: 0, nextAt: now + REMINDER_INTERVAL_MS };
  return { state: next, result: undefined };
}

/**
 * The user tapped 「確認した」: stop reminding about this availability.
 *
 * @returns Whether there was anything to acknowledge
 */
export function acknowledgeReminder(
  state: X2dStateDoc,
  now: number
): Transition<boolean> {
  if (!state.reminder || state.reminder.acknowledgedAt !== undefined) {
    return { state, result: false };
  }
  return {
    state: { ...state, reminder: { ...state.reminder, acknowledgedAt: now } },
    result: true,
  };
}

/** Rate-limits on-demand checks, so repeated taps cannot hammer the store. */
export function claimManualCheck(
  state: X2dStateDoc,
  now: number
): Transition<boolean> {
  if (now - (state.lastManualCheckAt ?? 0) < MANUAL_CHECK_COOLDOWN_MS) {
    return { state, result: false };
  }
  return { state: { ...state, lastManualCheckAt: now }, result: true };
}

/** Claims the (rare) filament check when it is due. */
export function claimFilamentCheck(
  state: X2dStateDoc,
  now: number
): Transition<boolean> {
  if (now < (state.filament?.nextCheckAt ?? 0)) {
    return { state, result: false };
  }
  return {
    state: {
      ...state,
      filament: {
        ...state.filament,
        nextCheckAt: now + FILAMENT_CHECK_INTERVAL_MS,
      },
    },
    result: true,
  };
}

/**
 * Records a filament reading.
 *
 * @returns The new summary when the deal switched on or off since the last
 *   definite reading; null on the first reading, on no change and on unknown
 */
export function applyFilamentObservation(
  state: X2dStateDoc,
  observation: FilamentObservation,
  now: number
): Transition<X2dFilamentSummary | null> {
  const filament = { ...state.filament, checkedAt: now };
  if (observation.kind === "unknown") {
    filament.lastDetail = `${observation.reason}: ${observation.detail}`.slice(
      0,
      300
    );
    return { state: { ...state, filament }, result: null };
  }
  delete filament.lastDetail;
  const { kind: _kind, ...reading } = observation;
  const summary: X2dFilamentSummary = { at: now, ...reading };
  const previous = state.filament?.summary;
  filament.summary = summary;
  return {
    state: { ...state, filament },
    result:
      previous !== undefined && previous.dealOn !== summary.dealOn
        ? summary
        : null,
  };
}

/* ------------------------------------------------------------------ *
 * Orchestration
 * ------------------------------------------------------------------ */

export interface X2dStore {
  getConfig(): Promise<X2dConfigDoc | null>;
  /** Switches monitoring off and records why. */
  disable(reason: string): Promise<void>;
  /**
   * Reads the state, applies `update` and writes the result atomically.
   * `update` may run more than once and must be free of side effects.
   */
  updateState<T>(
    update: (state: X2dStateDoc) => { state: X2dStateDoc; result: T }
  ): Promise<T>;
}

/** What a restock message is built from, besides the observation itself. */
export interface RestockContext {
  checkedAt: number;
  reason: NotifyReason;
  reminderNumber?: number;
  /** Whether to offer the 「確認した」 button. */
  remind: boolean;
  filament: X2dFilamentSummary | null;
}

export interface X2dDeps {
  now: () => number;
  store: X2dStore;
  observe: () => Promise<X2dObservation>;
  observeFilament: () => Promise<FilamentObservation>;
  /** The LINE user to notify, or null when nobody is registered. */
  getRecipient: () => Promise<string | null>;
  /**
   * Sends a push. Resolves "duplicate" when LINE reports the retry key as
   * already accepted; throws on any other failure.
   */
  push: (
    userId: string,
    message: LineMessage,
    retryKey?: string
  ) => Promise<"delivered" | "duplicate">;
  buildRestockMessage: (
    observation: X2dKnown,
    context: RestockContext
  ) => LineMessage;
  buildDegradedMessage: (detail: string, since: number) => LineMessage;
  buildEtaChangeMessage: (
    from: number | null,
    to: number | null,
    checkedAt: number
  ) => LineMessage;
  buildFilamentChangeMessage: (summary: X2dFilamentSummary) => LineMessage;
  newRetryKey: () => string;
  log: (
    level: "info" | "warn" | "error",
    message: string,
    data?: Record<string, unknown>
  ) => void;
}

export type X2dRunOutcome =
  | "disabled"
  | "expired"
  | "throttled"
  | "no_recipient"
  | "checked";

export interface X2dRunResult {
  outcome: X2dRunOutcome;
  observation?: X2dObservation;
  /** How the restock push ended, when one was attempted. */
  push?: PushResult;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * One scheduler tick: decide whether to check, check, and notify if needed.
 */
export async function runX2dCheck(deps: X2dDeps): Promise<X2dRunResult> {
  const { store, log } = deps;
  const now = deps.now();

  // 1. Off means off: one document read and nothing else.
  const config = await store.getConfig();
  if (!config?.enabled) {
    return { outcome: "disabled" };
  }

  // 2. Past the end of the sale there is nothing left to wait for. Switch off
  //    so later ticks stop at step 1, and never fetch the store again.
  if (now >= X2D_TARGET.deadlineMs) {
    await store.disable("deadline");
    log("info", "X2D watch reached its deadline, monitoring disabled");
    return { outcome: "expired" };
  }

  // 3. Interval / backoff, and the claim that keeps overlapping runs apart.
  const options: ObservationOptions = {
    intervalMs: clampX2dInterval(config.intervalMinutes) * 60_000,
    remind: config.remind === true,
  };
  const claimed = await store.updateState((state) =>
    claimTick(state, now, options.intervalMs)
  );
  if (!claimed) {
    return { outcome: "throttled" };
  }

  // 4. Without a recipient a result could not be delivered anyway.
  const userId = await deps.getRecipient();
  if (!userId) {
    log("warn", "X2D watch: no LINE user registered, skipping");
    return { outcome: "no_recipient" };
  }

  /** Informational pushes: sent once, not retried, never block the rest. */
  const pushInfo = async (label: string, message: LineMessage): Promise<boolean> => {
    try {
      await deps.push(userId, message);
      log("info", `X2D ${label} sent`);
      return true;
    } catch (err) {
      log("error", `X2D ${label} failed`, { error: errorText(err) });
      return false;
    }
  };

  // 5. Look at the store.
  const observation = await deps.observe();
  const checkedAt = deps.now();
  const decision = await store.updateState((state) =>
    applyObservation(state, observation, checkedAt, options, deps.newRetryKey)
  );

  if (observation.kind === "unknown") {
    log("warn", "X2D check could not determine availability", {
      reason: observation.reason,
      detail: observation.detail,
      httpStatus: observation.httpStatus,
    });
  } else {
    log("info", "X2D check result", {
      availability: observation.availability,
      priceYen: observation.priceYen,
      skuId: observation.skuId,
      skuCode: observation.skuCode,
      deepLink: observation.link.deepLink,
      evidence: observation.evidence,
      notify: decision.notify?.reason ?? null,
    });
  }

  // 6. Announce. This comes before anything else that talks to the network:
  //    nothing may delay the one message that matters.
  let pushResult: PushResult | undefined;
  if (decision.notify && observation.kind === "known") {
    const { retryKey, reason, reminderNumber } = decision.notify;
    try {
      pushResult = await deps.push(
        userId,
        deps.buildRestockMessage(observation, {
          checkedAt: decision.notify.checkedAt,
          reason,
          reminderNumber,
          remind: options.remind,
          filament: decision.filament,
        }),
        retryKey
      );
      log("info", "X2D notification sent", { reason, result: pushResult });
    } catch (err) {
      pushResult = "failed";
      log("error", "X2D notification failed, will retry on the next check", {
        error: errorText(err),
      });
    }
    const result = pushResult;
    await store.updateState((state) =>
      completeNotification(
        state,
        retryKey,
        result,
        isWithinBudget(observation),
        deps.now()
      )
    );
  }

  // 7. A watch that silently stopped seeing the store is worse than none.
  if (decision.alertDegraded && observation.kind === "unknown") {
    const since = await store.updateState((state) => ({
      state,
      result: state.failureSince ?? checkedAt,
    }));
    const sent = await pushInfo(
      "degraded alert",
      deps.buildDegradedMessage(
        `${observation.reason}: ${observation.detail}`,
        since
      )
    );
    if (sent) {
      await store.updateState((state) => ({
        state: { ...state, degradedAlerted: true },
        result: undefined,
      }));
    }
  }

  // 8. Heads-up when the announced restock date moves.
  if (decision.etaChange) {
    await pushInfo(
      "restock date change",
      deps.buildEtaChangeMessage(
        decision.etaChange.from,
        decision.etaChange.to,
        checkedAt
      )
    );
  }

  // 9. The filament page, rarely — and not at all while the store is refusing
  //    or failing requests, so trouble is never answered with more traffic.
  if (observation.kind === "known") {
    const due = await store.updateState((state) =>
      claimFilamentCheck(state, deps.now())
    );
    if (due) {
      const filament = await deps.observeFilament();
      if (filament.kind === "unknown") {
        log("warn", "Filament check could not be read", {
          reason: filament.reason,
          detail: filament.detail,
        });
      }
      const changed = await store.updateState((state) =>
        applyFilamentObservation(state, filament, deps.now())
      );
      if (changed) {
        await pushInfo(
          "filament deal change",
          deps.buildFilamentChangeMessage(changed)
        );
      }
    }
  }

  return { outcome: "checked", observation, push: pushResult };
}
