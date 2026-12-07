/**
 * Decision logic and orchestration for the stock watch.
 *
 * Each watch item waits for a condition on a product page — a configuration
 * becoming orderable, or a quantity discount applying — and has its own state.
 * The rules, in one place:
 *
 * - Notify once when the condition holds and that has not been announced yet,
 *   including on the very first check.
 * - Stay quiet while it keeps holding. The one exception is opt-in: with
 *   reminders switched on, the message is repeated a few times until the user
 *   taps 「確認した」, so a notification that arrives at 3 a.m. is not simply
 *   slept through.
 * - Only a definite "does not hold" reading ends it. "Unknown" (timeout,
 *   block, unrecognised page) changes nothing, so an outage in the middle of a
 *   restock cannot cause a second notification.
 * - A notification counts as sent only after LINE accepted it. A failed push
 *   is retried on the next check as the identical message with the same retry
 *   key, so a push that timed out but was in fact delivered is not delivered
 *   again.
 * - Two overlapping runs cannot both send: the decision to notify takes a
 *   short lease inside a transaction.
 *
 * Load on a store is bounded by construction: an item is checked at most once
 * a minute, a tick makes at most MAX_FETCHES_PER_HOST_PER_TICK requests to one
 * host and MAX_FETCHES_PER_TICK in all, there are no retries inside a tick,
 * pauses grow after every failure, and nothing is fetched for an item that is
 * switched off or past its deadline.
 *
 * The state transitions are pure functions; `runStockTick` wires them to
 * injected I/O so the whole flow is testable without Firestore or LINE.
 */

import type {
  LineMessage,
  StockItemDoc,
  StockMetaDoc,
  StockStateDoc,
} from "../types/index.js";
import type { StockKnown, StockObservation, VariantKnown } from "./stockPage.js";

/** One check a minute: the scheduler's own granularity, and the ceiling. */
export const STOCK_DEFAULT_INTERVAL_MINUTES = 1;
export const STOCK_MIN_INTERVAL_MINUTES = 1;
export const STOCK_MAX_INTERVAL_MINUTES = 60;

/** How many items may exist. Keeps both the load and the LINE cards small. */
export const MAX_STOCK_ITEMS = 5;
/** Requests one scheduler tick may make to a single host. */
export const MAX_FETCHES_PER_HOST_PER_TICK = 2;
/** Requests one scheduler tick may make in all (each can take 15 s). */
export const MAX_FETCHES_PER_TICK = 3;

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

/**
 * At most one "restock date changed" message in this long, in case the store
 * serves alternating values (e.g. from differently aged caches).
 */
export const ETA_ALERT_MIN_GAP_MS = 30 * 60_000;

/** Minimum gap between on-demand page requests made from LINE. */
export const MANUAL_FETCH_COOLDOWN_MS = 30_000;

export function clampStockInterval(minutes: number | undefined): number {
  if (minutes === undefined || !Number.isFinite(minutes)) {
    return STOCK_DEFAULT_INTERVAL_MINUTES;
  }
  return Math.min(
    STOCK_MAX_INTERVAL_MINUTES,
    Math.max(STOCK_MIN_INTERVAL_MINUTES, Math.round(minutes))
  );
}

/** Whether an observation means "the thing waited for is true right now". */
export function isMet(observation: StockObservation): boolean {
  if (observation.kind !== "known") {
    return false;
  }
  return observation.target === "variant"
    ? observation.availability === "orderable" ||
        observation.availability === "preorder"
    : observation.dealOn;
}

/**
 * Whether a reading is at or under the user's price limit. Without a limit —
 * and for a quantity discount, which has none — every reading is.
 */
export function isWithinBudget(
  observation: StockKnown,
  maxPriceYen: number | undefined
): boolean {
  if (observation.target !== "variant" || maxPriceYen === undefined) {
    return true;
  }
  return observation.priceYen !== null && observation.priceYen <= maxPriceYen;
}

/** The status recorded for a reading: an availability, or deal_on / deal_off. */
export function statusOf(observation: StockKnown): string {
  if (observation.target === "variant") {
    return observation.availability;
  }
  return observation.dealOn ? "deal_on" : "deal_off";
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

type Transition<S, T> = { state: S; result: T };

/**
 * Claims this tick. Writing `nextCheckAt` before any slow work means a second
 * run started for the same tick sees the claim and leaves.
 */
export function claimTick(
  state: StockStateDoc,
  now: number,
  intervalMs: number
): Transition<StockStateDoc, boolean> {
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
}

export interface ObservationOptions {
  intervalMs: number;
  /** Whether reminders are switched on. */
  remind: boolean;
  /** The item's price limit, if it has one. */
  maxPriceYen?: number;
}

/**
 * Everything the notification says about the store. Two observations with the
 * same fingerprint produce the same message.
 */
export function notificationFingerprint(observation: StockKnown): string {
  return observation.target === "variant"
    ? JSON.stringify([
        observation.availability,
        observation.priceYen,
        observation.taxIncluded,
        observation.skuCode,
        observation.variantName,
        observation.shipEtdMs,
        observation.preorderLabel,
        observation.shippingNote,
        observation.link.url,
        observation.warnings,
      ])
    : JSON.stringify([
        observation.dealOn,
        observation.unitPrices,
        observation.orderableSkus,
        observation.totalSkus,
        observation.mixable,
      ]);
}

function restockEtaOf(observation: StockKnown): number | null {
  return observation.target === "variant" ? observation.restockEtaMs : null;
}

/**
 * Folds one observation into the state and decides whether to notify.
 *
 * @param newRetryKey - Supplies a UUID when a new notification is started
 */
export function applyObservation(
  state: StockStateDoc,
  observation: StockObservation,
  now: number,
  options: ObservationOptions,
  newRetryKey: () => string
): Transition<StockStateDoc, ObservationOutcome> {
  const { intervalMs } = options;
  const quiet: ObservationOutcome = {
    notify: null,
    alertDegraded: false,
    etaChange: null,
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

  const status = statusOf(observation);
  const next: StockStateDoc = {
    ...state,
    checkedAt: now,
    nextCheckAt: now + intervalMs,
    lastOutcome: status,
    lastKnown: {
      at: now,
      status,
      priceYen: observation.target === "variant" ? observation.priceYen : null,
      restockEtaMs: restockEtaOf(observation),
      ...(observation.target === "bulk"
        ? {
            bulk: {
              totalSkus: observation.totalSkus,
              orderableSkus: observation.orderableSkus,
              qualifyingSkus: observation.qualifyingSkus,
              unitPrices: observation.unitPrices,
              mixable: observation.mixable,
            },
          }
        : {}),
    },
    failureStreak: 0,
  };
  delete next.lastDetail;
  delete next.failureSince;
  delete next.degradedAlerted;

  if (!isMet(observation)) {
    // It is over. Whatever was announced, or was still waiting to be, no
    // longer applies; the next time is a new one.
    next.announced = false;
    next.announcedWithinBudget = false;
    delete next.pending;
    delete next.reminder;

    // A moved restock date is the earliest hint that stock is on its way.
    const previous = state.lastKnown;
    const etaChange =
      status === "sold_out" &&
      previous?.status === "sold_out" &&
      previous.restockEtaMs !== restockEtaOf(observation) &&
      now - (state.lastEtaAlertAt ?? 0) >= ETA_ALERT_MIN_GAP_MS
        ? { from: previous.restockEtaMs, to: restockEtaOf(observation) }
        : null;
    if (etaChange) {
      next.lastEtaAlertAt = now;
    }
    return { state: next, result: { ...quiet, etaChange } };
  }

  const withinBudget = isWithinBudget(observation, options.maxPriceYen);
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
    `#budget${options.maxPriceYen ?? "none"}` +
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
  state: StockStateDoc,
  retryKey: string,
  result: PushResult,
  withinBudgetNow: boolean,
  now: number
): Transition<StockStateDoc, void> {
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

  const next: StockStateDoc = { ...state, lastNotifiedAt: now };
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
  state: StockStateDoc,
  now: number
): Transition<StockStateDoc, boolean> {
  if (!state.reminder || state.reminder.acknowledgedAt !== undefined) {
    return { state, result: false };
  }
  return {
    state: { ...state, reminder: { ...state.reminder, acknowledgedAt: now } },
    result: true,
  };
}

/** Rate-limits on-demand requests, so repeated taps cannot hammer a store. */
export function claimManualFetch(
  meta: StockMetaDoc,
  now: number
): Transition<StockMetaDoc, boolean> {
  if (now - (meta.lastManualFetchAt ?? 0) < MANUAL_FETCH_COOLDOWN_MS) {
    return { state: meta, result: false };
  }
  return { state: { ...meta, lastManualFetchAt: now }, result: true };
}

/* ------------------------------------------------------------------ *
 * Orchestration
 * ------------------------------------------------------------------ */

export interface StockStore {
  /** Items that are switched on. */
  listEnabled(): Promise<StockItemDoc[]>;
  /** Switches one item off and records why. */
  disable(id: string, reason: string): Promise<void>;
  getState(id: string): Promise<StockStateDoc>;
  /**
   * Reads an item's state, applies `update` and writes the result atomically.
   * `update` may run more than once and must be free of side effects.
   */
  updateState<T>(
    id: string,
    update: (state: StockStateDoc) => { state: StockStateDoc; result: T }
  ): Promise<T>;
}

/** What a notification is built from, besides the observation itself. */
export interface NotificationContext {
  checkedAt: number;
  reason: NotifyReason;
  reminderNumber?: number;
}

export interface StockDeps {
  now: () => number;
  store: StockStore;
  /** Looks at the item's page: exactly one request. */
  observe: (item: StockItemDoc) => Promise<StockObservation>;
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
  buildNotification: (
    item: StockItemDoc,
    observation: StockKnown,
    context: NotificationContext
  ) => LineMessage;
  buildDegradedMessage: (
    item: StockItemDoc,
    detail: string,
    since: number
  ) => LineMessage;
  buildEtaChangeMessage: (
    item: StockItemDoc,
    observation: VariantKnown,
    from: number | null,
    to: number | null,
    checkedAt: number
  ) => LineMessage;
  newRetryKey: () => string;
  log: (
    level: "info" | "warn" | "error",
    message: string,
    data?: Record<string, unknown>
  ) => void;
}

export type ItemOutcome =
  /** Past its deadline: switched off, the store not contacted. */
  | "expired"
  /** Not due yet, or another run has this tick. */
  | "throttled"
  /** Due, but this tick's request budget was used up; first in line next time. */
  | "deferred"
  | "checked";

export interface ItemResult {
  id: string;
  outcome: ItemOutcome;
  observation?: StockObservation;
  /** How the notification push ended, when one was attempted. */
  push?: PushResult;
}

export interface TickResult {
  /** "idle": nothing is switched on. */
  outcome: "idle" | "no_recipient" | "ran";
  items: ItemResult[];
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Checks one item that has been found due and within budget. */
async function checkItem(
  deps: StockDeps,
  item: StockItemDoc,
  userId: string,
  options: ObservationOptions
): Promise<ItemResult> {
  const { store, log } = deps;
  const tag = { item: item.id, label: item.label };

  /** Informational pushes: sent once, not retried, never block the rest. */
  const pushInfo = async (label: string, message: LineMessage): Promise<boolean> => {
    try {
      await deps.push(userId, message);
      log("info", `Stock watch: ${label} sent`, tag);
      return true;
    } catch (err) {
      log("error", `Stock watch: ${label} failed`, { ...tag, error: errorText(err) });
      return false;
    }
  };

  const observation = await deps.observe(item);
  const checkedAt = deps.now();
  const decision = await store.updateState(item.id, (state) =>
    applyObservation(state, observation, checkedAt, options, deps.newRetryKey)
  );

  if (observation.kind === "unknown") {
    log("warn", "Stock watch: could not determine the state", {
      ...tag,
      reason: observation.reason,
      detail: observation.detail,
      httpStatus: observation.httpStatus,
    });
  } else {
    log("info", "Stock watch: check result", {
      ...tag,
      status: statusOf(observation),
      ...(observation.target === "variant"
        ? {
            priceYen: observation.priceYen,
            skuId: observation.skuId,
            deepLink: observation.link.deepLink,
            evidence: observation.evidence,
          }
        : {
            orderableSkus: observation.orderableSkus,
            qualifyingSkus: observation.qualifyingSkus,
          }),
      notify: decision.notify?.reason ?? null,
    });
  }

  // Announce. Nothing may delay the one message that matters.
  let pushResult: PushResult | undefined;
  if (decision.notify && observation.kind === "known") {
    const { retryKey, reason, reminderNumber } = decision.notify;
    try {
      pushResult = await deps.push(
        userId,
        deps.buildNotification(item, observation, {
          checkedAt: decision.notify.checkedAt,
          reason,
          reminderNumber,
        }),
        retryKey
      );
      log("info", "Stock watch: notification sent", {
        ...tag,
        reason,
        result: pushResult,
      });
    } catch (err) {
      pushResult = "failed";
      log("error", "Stock watch: notification failed, will retry on the next check", {
        ...tag,
        error: errorText(err),
      });
    }
    const result = pushResult;
    await store.updateState(item.id, (state) =>
      completeNotification(
        state,
        retryKey,
        result,
        isWithinBudget(observation, options.maxPriceYen),
        deps.now()
      )
    );
  }

  // A watch that silently stopped seeing the store is worse than none.
  if (decision.alertDegraded && observation.kind === "unknown") {
    const since = (await store.getState(item.id)).failureSince ?? checkedAt;
    const sent = await pushInfo(
      "degraded alert",
      deps.buildDegradedMessage(
        item,
        `${observation.reason}: ${observation.detail}`,
        since
      )
    );
    if (sent) {
      await store.updateState(item.id, (state) => ({
        state: { ...state, degradedAlerted: true },
        result: undefined,
      }));
    }
  }

  // Heads-up when the announced restock date moves.
  if (
    decision.etaChange &&
    observation.kind === "known" &&
    observation.target === "variant"
  ) {
    await pushInfo(
      "restock date change",
      deps.buildEtaChangeMessage(
        item,
        observation,
        decision.etaChange.from,
        decision.etaChange.to,
        checkedAt
      )
    );
  }

  return { id: item.id, outcome: "checked", observation, push: pushResult };
}

/**
 * One scheduler tick: for every item that is switched on, decide whether a
 * check is due, check, and notify if needed.
 */
export async function runStockTick(deps: StockDeps): Promise<TickResult> {
  const { store, log } = deps;

  // 1. Nothing switched on: one query and nothing else.
  const items = await store.listEnabled();
  if (items.length === 0) {
    return { outcome: "idle", items: [] };
  }

  // 2. Past its deadline there is nothing left to wait for. Switch the item
  //    off so later ticks skip it, and never fetch its page again.
  const now = deps.now();
  const results: ItemResult[] = [];
  const active: StockItemDoc[] = [];
  for (const item of items) {
    if (item.deadlineMs !== undefined && now >= item.deadlineMs) {
      await store.disable(item.id, "deadline");
      log("info", "Stock watch: item reached its deadline, switched off", {
        item: item.id,
        label: item.label,
      });
      results.push({ id: item.id, outcome: "expired" });
    } else {
      active.push(item);
    }
  }
  if (active.length === 0) {
    return { outcome: "ran", items: results };
  }

  // 3. Without a recipient a result could not be delivered anyway.
  const userId = await deps.getRecipient();
  if (!userId) {
    log("warn", "Stock watch: no LINE user registered, skipping");
    return { outcome: "no_recipient", items: results };
  }

  // 4. Least recently checked first, so an item that had to wait for the
  //    request budget is the first to be served on the next tick.
  const states = new Map<string, StockStateDoc>();
  for (const item of active) {
    states.set(item.id, await store.getState(item.id));
  }
  active.sort(
    (a, b) =>
      (states.get(a.id)?.checkedAt ?? 0) - (states.get(b.id)?.checkedAt ?? 0) ||
      Number(a.id) - Number(b.id)
  );

  let fetches = 0;
  const fetchesByHost = new Map<string, number>();
  for (const item of active) {
    const options: ObservationOptions = {
      intervalMs: clampStockInterval(item.intervalMinutes) * 60_000,
      remind: item.remind === true,
      maxPriceYen: item.maxPriceYen,
    };
    const host = hostOf(item.url);
    const tickNow = deps.now();
    const due =
      tickNow + TICK_SLACK_MS >= (states.get(item.id)?.nextCheckAt ?? 0);
    if (
      due &&
      (fetches >= MAX_FETCHES_PER_TICK ||
        (fetchesByHost.get(host) ?? 0) >= MAX_FETCHES_PER_HOST_PER_TICK)
    ) {
      // Left unclaimed on purpose: it stays due.
      results.push({ id: item.id, outcome: "deferred" });
      continue;
    }
    // Interval / backoff, and the claim that keeps overlapping runs apart.
    const claimed = await store.updateState(item.id, (state) =>
      claimTick(state, tickNow, options.intervalMs)
    );
    if (!claimed) {
      results.push({ id: item.id, outcome: "throttled" });
      continue;
    }
    fetches++;
    fetchesByHost.set(host, (fetchesByHost.get(host) ?? 0) + 1);
    try {
      results.push(await checkItem(deps, item, userId, options));
    } catch (err) {
      // One item's trouble must not cost the others their turn.
      log("error", "Stock watch: item check failed", {
        item: item.id,
        error: errorText(err),
      });
      results.push({ id: item.id, outcome: "checked" });
    }
  }
  return { outcome: "ran", items: results };
}
