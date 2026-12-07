import { describe, it, expect, vi } from "vitest";
import type { LineMessage, X2dConfigDoc, X2dStateDoc } from "../src/types/index.js";
import type { FilamentKnown, FilamentObservation } from "../src/lib/x2dFilament.js";
import {
  X2D_TARGET,
  parseX2dPage,
  type X2dKnown,
  type X2dObservation,
  type X2dUnknown,
} from "../src/lib/x2dPage.js";
import {
  DEGRADED_AFTER_MS,
  ETA_ALERT_MIN_GAP_MS,
  FILAMENT_CHECK_INTERVAL_MS,
  MANUAL_CHECK_COOLDOWN_MS,
  MAX_REMINDERS,
  REMINDER_INTERVAL_MS,
  acknowledgeReminder,
  applyFilamentObservation,
  applyObservation,
  backoffMs,
  claimManualCheck,
  claimTick,
  clampX2dInterval,
  completeNotification,
  runX2dCheck,
  type RestockContext,
  type X2dDeps,
  type X2dStore,
} from "../src/lib/x2dWatch.js";
import {
  CAPTURED,
  comboInStock,
  comboPreorder,
  onlySingleInStock,
} from "./helpers/x2dFixture.js";

const MINUTE = 60_000;
/** 2026-12-09 03:00 JST: inside the monitoring period, in the small hours. */
const START = Date.parse("2026-12-09T03:00:00+09:00");

function observe(html: string): X2dObservation {
  return parseX2dPage(html);
}

const SOLD_OUT = observe(CAPTURED) as X2dKnown;
const IN_STOCK = observe(comboInStock()) as X2dKnown;
const OVER_BUDGET = observe(comboInStock(CAPTURED, 150_000)) as X2dKnown;
const PREORDER = observe(comboPreorder()) as X2dKnown;
const SINGLE_ONLY = observe(onlySingleInStock()) as X2dKnown;
const TIMEOUT: X2dUnknown = {
  kind: "unknown",
  reason: "timeout",
  detail: "no response within 15000 ms",
};
/** The same sold-out page with the announced restock date moved a day earlier. */
const SOLD_OUT_EARLIER: X2dKnown = {
  ...SOLD_OUT,
  restockEtaMs: (SOLD_OUT.restockEtaMs ?? 0) - 24 * 60 * 60_000,
};
/** PLA Matte as it was on 2026-12-07: six rolls get 35% off, every colour. */
const DEAL_ON: FilamentKnown = {
  kind: "known",
  dealOn: true,
  totalSkus: 42,
  orderableSkus: 31,
  qualifyingSkus: 31,
  qualifyingColors: 25,
  unitPrices: [
    { unitYen: 1560, listYen: 2400 },
    { unitYen: 1885, listYen: 2900 },
  ],
  mixable: true,
};
const DEAL_OFF: FilamentKnown = {
  ...DEAL_ON,
  dealOn: false,
  qualifyingSkus: 0,
  qualifyingColors: 0,
  unitPrices: [],
};
/** The options most pure-function tests use: 2-minute interval, no reminders. */
const PLAIN = { intervalMs: 2 * 60_000, remind: false };

/** In-memory stand-in for x2d/config and x2d/state. */
function memoryStore(config: X2dConfigDoc | null = { enabled: true, updatedAt: 0 }) {
  const store = {
    config,
    state: {} as X2dStateDoc,
    async getConfig() {
      return store.config;
    },
    async disable(reason: string) {
      store.config = { enabled: false, endedReason: reason, updatedAt: 0 };
    },
    async updateState<T>(
      update: (state: X2dStateDoc) => { state: X2dStateDoc; result: T }
    ): Promise<T> {
      const { state, result } = update(store.state);
      store.state = state;
      return result;
    },
  };
  return store satisfies X2dStore;
}

interface Harness {
  store: ReturnType<typeof memoryStore>;
  clock: { now: number };
  observations: X2dObservation[];
  observeCalls: number;
  /** What the filament page shows on successive checks; the last repeats. */
  filament: FilamentObservation[];
  filamentCalls: number;
  /** Network-facing calls in the order they happened. */
  events: string[];
  /** What each restock message was built from. */
  contexts: RestockContext[];
  pushes: Array<{ userId: string; message: LineMessage; retryKey?: string }>;
  /** The check time each restock message was built with. */
  messageTimes: number[];
  /** Result of the next pushes, consumed in order; default "delivered". */
  pushScript: Array<"delivered" | "duplicate" | Error>;
  recipient: string | null;
  deps: X2dDeps;
  /** Runs one tick at the current time. */
  tick: () => ReturnType<typeof runX2dCheck>;
  /** Advances the clock, then runs one tick. */
  tickAfter: (ms: number) => ReturnType<typeof runX2dCheck>;
}

/**
 * @param observations - What the store shows on successive checks; the last
 *   entry repeats
 */
function harness(
  observations: X2dObservation[],
  config?: X2dConfigDoc | null
): Harness {
  let keys = 0;
  const h: Harness = {
    store: memoryStore(config),
    clock: { now: START },
    observations,
    observeCalls: 0,
    filament: [DEAL_ON],
    filamentCalls: 0,
    events: [],
    contexts: [],
    pushes: [],
    messageTimes: [],
    pushScript: [],
    recipient: "U-test",
    deps: undefined as unknown as X2dDeps,
    tick: () => runX2dCheck(h.deps),
    tickAfter: (ms) => {
      h.clock.now += ms;
      return runX2dCheck(h.deps);
    },
  };
  h.deps = {
    now: () => h.clock.now,
    store: h.store,
    observe: async () => {
      const index = Math.min(h.observeCalls, h.observations.length - 1);
      h.observeCalls++;
      h.events.push("observe");
      return h.observations[index];
    },
    observeFilament: async () => {
      const index = Math.min(h.filamentCalls, h.filament.length - 1);
      h.filamentCalls++;
      h.events.push("filament");
      return h.filament[index];
    },
    getRecipient: async () => h.recipient,
    push: async (userId, message, retryKey) => {
      h.pushes.push({ userId, message, retryKey });
      h.events.push("push");
      const scripted = h.pushScript.shift() ?? "delivered";
      if (scripted instanceof Error) {
        throw scripted;
      }
      return scripted;
    },
    buildRestockMessage: (observation, context) => {
      h.messageTimes.push(context.checkedAt);
      h.contexts.push(context);
      return {
        type: "text",
        text: `${context.reason}:${observation.availability}:${observation.priceYen}`,
      };
    },
    buildDegradedMessage: (detail) => ({ type: "text", text: `degraded:${detail}` }),
    buildEtaChangeMessage: (from, to) => ({ type: "text", text: `eta:${from}:${to}` }),
    buildFilamentChangeMessage: (summary) => ({
      type: "text",
      text: `filament:${summary.dealOn ? "on" : "off"}`,
    }),
    newRetryKey: () => `key-${++keys}`,
    log: () => undefined,
  };
  return h;
}

function texts(h: Harness): string[] {
  return h.pushes.map((push) =>
    push.message.type === "text" ? push.message.text : push.message.altText
  );
}

/** Restock notifications only: they carry a retry key, outage warnings do not. */
function restockPushes(h: Harness): Harness["pushes"] {
  return h.pushes.filter((push) => push.retryKey !== undefined);
}

describe("runX2dCheck: when to notify", () => {
  it("notifies once when the Combo is already orderable on the first check", async () => {
    const h = harness([IN_STOCK]);
    const result = await h.tick();

    expect(result).toMatchObject({ outcome: "checked", push: "delivered" });
    expect(texts(h)).toEqual(["restock:orderable:144000"]);
    expect(h.pushes[0].userId).toBe("U-test");
    expect(h.store.state.announced).toBe(true);
  });

  it("does not repeat itself while the same stock lasts", async () => {
    const h = harness([IN_STOCK]);
    await h.tick();
    for (let i = 0; i < 10; i++) {
      await h.tickAfter(2 * MINUTE);
    }
    expect(h.observeCalls).toBe(11);
    expect(h.pushes).toHaveLength(1);
  });

  it("stays quiet while only a restock date is announced", async () => {
    const h = harness([SOLD_OUT]);
    for (let i = 0; i < 5; i++) {
      await h.tickAfter(2 * MINUTE);
    }
    expect(h.pushes).toHaveLength(0);
    expect(h.store.state.lastOutcome).toBe("sold_out");
  });

  it("stays quiet when only the standalone printer is in stock", async () => {
    const h = harness([SINGLE_ONLY]);
    await h.tick();
    expect(h.pushes).toHaveLength(0);
  });

  it("announces pre-orders that are accepted now", async () => {
    const h = harness([SOLD_OUT, PREORDER]);
    await h.tick();
    await h.tickAfter(2 * MINUTE);
    expect(texts(h)).toEqual(["restock:preorder:144000"]);
  });

  it("still announces a restock above the price limit", async () => {
    const h = harness([SOLD_OUT, OVER_BUDGET]);
    await h.tick();
    await h.tickAfter(2 * MINUTE);
    expect(texts(h)).toEqual(["restock:orderable:150000"]);
    expect(h.store.state).toMatchObject({
      announced: true,
      announcedWithinBudget: false,
    });
  });

  it("notifies again after a definite sell-out and a new restock", async () => {
    const h = harness([IN_STOCK, SOLD_OUT, IN_STOCK]);
    await h.tick();
    await h.tickAfter(2 * MINUTE);
    await h.tickAfter(2 * MINUTE);
    expect(texts(h)).toEqual([
      "restock:orderable:144000",
      "restock:orderable:144000",
    ]);
    // A new availability gets a new idempotency key.
    expect(h.pushes[0].retryKey).not.toBe(h.pushes[1].retryKey);
  });

  it("does not notify again when only an unknown result came in between", async () => {
    const h = harness([IN_STOCK, TIMEOUT, TIMEOUT, IN_STOCK, IN_STOCK]);
    await h.tick();
    for (let i = 0; i < 4; i++) {
      await h.tickAfter(60 * MINUTE);
    }
    expect(h.observeCalls).toBe(5);
    expect(restockPushes(h)).toHaveLength(1);
  });

  it("does not treat unknown as sold out: sold out → unknown → in stock notifies once", async () => {
    const h = harness([SOLD_OUT, TIMEOUT, IN_STOCK, TIMEOUT, IN_STOCK]);
    for (let i = 0; i < 5; i++) {
      await h.tickAfter(60 * MINUTE);
    }
    expect(restockPushes(h)).toHaveLength(1);
  });

  it("tells the user once more when an over-budget restock drops within budget", async () => {
    const h = harness([OVER_BUDGET, IN_STOCK, IN_STOCK, OVER_BUDGET, IN_STOCK]);
    for (let i = 0; i < 5; i++) {
      await h.tickAfter(2 * MINUTE);
    }
    expect(texts(h)).toEqual([
      "restock:orderable:150000",
      "price_drop:orderable:144000",
    ]);
  });
});

describe("runX2dCheck: LINE delivery", () => {
  it("retries a failed push on the next check with the same retry key", async () => {
    const h = harness([IN_STOCK]);
    h.pushScript = [new Error("LINE push failed: 500 - oops")];

    const first = await h.tick();
    expect(first.push).toBe("failed");
    expect(h.store.state.announced).toBeFalsy();

    const second = await h.tickAfter(2 * MINUTE);
    expect(second.push).toBe("delivered");
    expect(h.pushes).toHaveLength(2);
    expect(h.pushes[1].retryKey).toBe(h.pushes[0].retryKey);

    await h.tickAfter(2 * MINUTE);
    expect(h.pushes).toHaveLength(2);
    expect(h.store.state.announced).toBe(true);
    expect(h.store.state.pending).toBeUndefined();
  });

  it("resends the identical message on a retry, as LINE's retry key requires", async () => {
    const h = harness([IN_STOCK]);
    h.pushScript = [new Error("LINE push failed: 500 - oops")];
    await h.tick();
    await h.tickAfter(2 * MINUTE);

    expect(h.pushes[1].message).toEqual(h.pushes[0].message);
    // Including the printed check time: that of the first attempt.
    expect(h.messageTimes).toEqual([START, START]);
  });

  it("uses a new key when what there is to say changed before the retry", async () => {
    const h = harness([OVER_BUDGET, IN_STOCK]);
    h.pushScript = [new Error("LINE push failed: 500 - oops")];
    await h.tick();
    await h.tickAfter(2 * MINUTE);

    expect(texts(h)).toEqual([
      "restock:orderable:150000",
      "restock:orderable:144000",
    ]);
    expect(h.pushes[1].retryKey).not.toBe(h.pushes[0].retryKey);
    expect(h.messageTimes).toEqual([START, START + 2 * MINUTE]);
  });

  it("keeps retrying while LINE keeps failing", async () => {
    const h = harness([IN_STOCK]);
    h.pushScript = [new Error("1"), new Error("2"), new Error("3")];
    for (let i = 0; i < 4; i++) {
      await h.tickAfter(2 * MINUTE);
    }
    expect(h.pushes).toHaveLength(4);
    expect(new Set(h.pushes.map((push) => push.retryKey)).size).toBe(1);
    expect(h.store.state.announced).toBe(true);
  });

  it("accepts LINE's 'already delivered' answer instead of sending again", async () => {
    // First attempt timed out on our side but LINE had accepted it.
    const h = harness([IN_STOCK]);
    h.pushScript = [new Error("The operation timed out"), "duplicate"];
    await h.tick();
    const second = await h.tickAfter(2 * MINUTE);

    expect(second.push).toBe("duplicate");
    expect(h.store.state.announced).toBe(true);
    await h.tickAfter(2 * MINUTE);
    expect(h.pushes).toHaveLength(2);
  });

  it("drops an undelivered notification once the stock is gone", async () => {
    const h = harness([IN_STOCK, SOLD_OUT, SOLD_OUT]);
    h.pushScript = [new Error("down")];
    await h.tick();
    await h.tickAfter(2 * MINUTE);
    await h.tickAfter(2 * MINUTE);
    expect(h.pushes).toHaveLength(1);
    expect(h.store.state.pending).toBeUndefined();
  });

  it("skips the check when nobody is registered", async () => {
    const h = harness([IN_STOCK]);
    h.recipient = null;
    expect((await h.tick()).outcome).toBe("no_recipient");
    expect(h.observeCalls).toBe(0);
    expect(h.pushes).toHaveLength(0);
  });
});

describe("runX2dCheck: concurrent runs", () => {
  it("lets only one of two simultaneous ticks check and notify", async () => {
    const h = harness([IN_STOCK]);
    const results = await Promise.all([h.tick(), h.tick(), h.tick()]);

    expect(results.map((result) => result.outcome).sort()).toEqual([
      "checked",
      "throttled",
      "throttled",
    ]);
    expect(h.observeCalls).toBe(1);
    expect(h.pushes).toHaveLength(1);
  });

  it("does not send twice when a second run decides while the first is still sending", () => {
    // Two runs got past the tick claim (e.g. a slow run and the next tick).
    const first = applyObservation({}, IN_STOCK, START, PLAIN, () => "key-a");
    expect(first.result.notify).toEqual({
      retryKey: "key-a",
      reason: "restock",
      checkedAt: START,
    });

    const second = applyObservation(
      first.state,
      IN_STOCK,
      START + 5_000,
      PLAIN,
      () => "key-b"
    );
    expect(second.result.notify).toBeNull();
    expect(second.state.pending?.retryKey).toBe("key-a");
  });

  it("lets a later run take over with the same key once a stuck send's lease expires", () => {
    const first = applyObservation({}, IN_STOCK, START, PLAIN, () => "key-a");
    const later = applyObservation(
      first.state,
      IN_STOCK,
      START + 2 * MINUTE,
      PLAIN,
      () => "key-b"
    );
    expect(later.result.notify).toEqual({
      retryKey: "key-a",
      reason: "restock",
      checkedAt: START,
    });
  });

  it("ignores a completion for a notification that was superseded", () => {
    const state: X2dStateDoc = { announced: false };
    expect(
      completeNotification(state, "stale-key", "delivered", true, START).state
    ).toBe(state);
  });
});

describe("runX2dCheck: schedule, backoff and deadline", () => {
  it("checks at the configured interval, not on every tick", async () => {
    const h = harness([SOLD_OUT], { enabled: true, intervalMinutes: 2, updatedAt: 0 });
    for (let i = 0; i < 10; i++) {
      await h.tickAfter(MINUTE);
    }
    expect(h.observeCalls).toBe(5);
  });

  it("does nothing while disabled", async () => {
    const h = harness([IN_STOCK], { enabled: false, updatedAt: 0 });
    expect((await h.tick()).outcome).toBe("disabled");
    expect(h.observeCalls).toBe(0);
    expect(h.store.state).toEqual({});
  });

  it("does nothing when it has never been configured", async () => {
    const h = harness([IN_STOCK], null);
    expect((await h.tick()).outcome).toBe("disabled");
    expect(h.observeCalls).toBe(0);
  });

  it("runs at 3 a.m.: there is no night pause", async () => {
    const h = harness([IN_STOCK]);
    expect(new Date(h.clock.now).getUTCHours()).toBe(18); // 03:00 JST
    expect((await h.tick()).outcome).toBe("checked");
  });

  it("still checks in the last minute of the sale", async () => {
    const h = harness([IN_STOCK]);
    h.clock.now = Date.parse("2026-12-10T23:59:30+09:00");
    expect((await h.tick()).outcome).toBe("checked");
    expect(h.pushes).toHaveLength(1);
  });

  it("stops fetching after the deadline and switches itself off", async () => {
    const h = harness([IN_STOCK]);
    h.clock.now = Date.parse("2026-12-11T00:00:00+09:00");

    expect((await h.tick()).outcome).toBe("expired");
    expect(h.store.config).toMatchObject({ enabled: false, endedReason: "deadline" });
    expect((await h.tickAfter(MINUTE)).outcome).toBe("disabled");
    expect(h.observeCalls).toBe(0);
    expect(h.pushes).toHaveLength(0);
  });

  it("spaces attempts further apart while the store keeps failing", async () => {
    const h = harness([TIMEOUT]);
    const gaps: number[] = [];
    let last = 0;
    for (let minute = 0; minute < 180; minute++) {
      const result = await h.tickAfter(MINUTE);
      if (result.outcome === "checked") {
        gaps.push(minute - last);
        last = minute;
      }
    }
    // 1-minute interval: 2, 4, 8, 16, then capped at 30 minutes.
    expect(gaps.slice(1, 7)).toEqual([2, 4, 8, 16, 30, 30]);
    expect(restockPushes(h)).toHaveLength(0);
  });

  it("honours Retry-After on a rate limit", async () => {
    const limited: X2dUnknown = {
      kind: "unknown",
      reason: "rate_limited",
      detail: "the store answered 429",
      httpStatus: 429,
      retryAfterMs: 20 * MINUTE,
    };
    const h = harness([limited, SOLD_OUT]);
    await h.tick();
    expect((await h.tickAfter(19 * MINUTE)).outcome).toBe("throttled");
    expect((await h.tickAfter(MINUTE)).outcome).toBe("checked");
  });

  it("returns to the normal interval after a successful read", async () => {
    const h = harness([TIMEOUT, TIMEOUT, SOLD_OUT]);
    await h.tick();
    await h.tickAfter(30 * MINUTE);
    await h.tickAfter(30 * MINUTE);
    expect(h.store.state).toMatchObject({ failureStreak: 0, lastOutcome: "sold_out" });
    expect(h.store.state.failureSince).toBeUndefined();
    expect((await h.tickAfter(2 * MINUTE)).outcome).toBe("checked");
  });

  it("records why the last attempt was unknown, and keeps the last known reading", async () => {
    const h = harness([SOLD_OUT, TIMEOUT]);
    await h.tick();
    await h.tickAfter(2 * MINUTE);
    expect(h.store.state).toMatchObject({
      lastOutcome: "unknown",
      lastDetail: "timeout: no response within 15000 ms",
      failureStreak: 1,
      lastKnown: { availability: "sold_out", priceYen: 144_000 },
    });
  });

  it("warns once when the store has been unreadable for a while", async () => {
    const h = harness([TIMEOUT]);
    for (let minute = 0; minute < 120; minute++) {
      await h.tickAfter(MINUTE);
    }
    expect(texts(h)).toEqual([
      "degraded:timeout: no response within 15000 ms",
    ]);
    expect(h.store.state.failureSince).toBeLessThanOrEqual(
      h.clock.now - DEGRADED_AFTER_MS
    );
  });

  it("can warn again in a later outage, after a successful read in between", async () => {
    const h = harness([TIMEOUT, TIMEOUT, TIMEOUT, SOLD_OUT, TIMEOUT]);
    for (let i = 0; i < 12; i++) {
      await h.tickAfter(30 * MINUTE);
    }
    expect(h.pushes).toHaveLength(2);
  });
});

describe("runX2dCheck: reminders (opt-in)", () => {
  const REMIND: X2dConfigDoc = { enabled: true, remind: true, updatedAt: 0 };

  it("sends one message per restock unless reminders are switched on", async () => {
    const h = harness([IN_STOCK]);
    for (let minute = 0; minute < 30; minute++) {
      await h.tickAfter(MINUTE);
    }
    expect(h.pushes).toHaveLength(1);
  });

  it("repeats a few times, a few minutes apart, then stops by itself", async () => {
    const h = harness([IN_STOCK], REMIND);
    const sentAt: number[] = [];
    for (let minute = 0; minute < 40; minute++) {
      const before = h.pushes.length;
      await h.tickAfter(MINUTE);
      if (h.pushes.length > before) {
        sentAt.push(minute);
      }
    }
    expect(texts(h)).toEqual([
      "restock:orderable:144000",
      ...Array.from({ length: MAX_REMINDERS }, () => "reminder:orderable:144000"),
    ]);
    expect(sentAt).toEqual([0, 3, 6, 9]);
    expect(REMINDER_INTERVAL_MS).toBe(3 * MINUTE);
    expect(h.contexts.map((context) => context.reminderNumber)).toEqual([
      undefined,
      1,
      2,
      3,
    ]);
    // Every reminder is its own message with its own idempotency key.
    expect(new Set(h.pushes.map((push) => push.retryKey)).size).toBe(4);
  });

  it("stops as soon as the user acknowledges", async () => {
    const h = harness([IN_STOCK], REMIND);
    await h.tick();
    await h.tickAfter(3 * MINUTE);
    expect(h.pushes).toHaveLength(2);

    const acknowledged = await h.store.updateState((state) =>
      acknowledgeReminder(state, h.clock.now)
    );
    expect(acknowledged).toBe(true);
    for (let minute = 0; minute < 20; minute++) {
      await h.tickAfter(MINUTE);
    }
    expect(h.pushes).toHaveLength(2);
    // Nothing left to acknowledge the second time.
    expect(acknowledgeReminder(h.store.state, h.clock.now).result).toBe(false);
  });

  it("reminds again for a new restock after an acknowledged one sold out", async () => {
    const h = harness([IN_STOCK, SOLD_OUT, IN_STOCK], REMIND);
    await h.tick();
    await h.store.updateState((state) => acknowledgeReminder(state, h.clock.now));
    await h.tickAfter(MINUTE); // sold out
    expect(h.store.state.reminder).toBeUndefined();
    for (let minute = 0; minute < 5; minute++) {
      await h.tickAfter(MINUTE);
    }
    expect(texts(h)).toEqual([
      "restock:orderable:144000",
      "restock:orderable:144000",
      "reminder:orderable:144000",
    ]);
  });

  it("does not nag about a price above the limit", async () => {
    const h = harness([OVER_BUDGET], REMIND);
    for (let minute = 0; minute < 20; minute++) {
      await h.tickAfter(MINUTE);
    }
    expect(texts(h)).toEqual(["restock:orderable:150000"]);
  });

  it("does not remind while the store cannot be read", async () => {
    const h = harness([IN_STOCK, TIMEOUT], REMIND);
    await h.tick();
    for (let minute = 0; minute < 10; minute++) {
      await h.tickAfter(MINUTE);
    }
    expect(restockPushes(h)).toHaveLength(1);
  });

  it("retries a failed reminder with the same key and counts it once", async () => {
    const h = harness([IN_STOCK], REMIND);
    await h.tick();
    h.pushScript = [new Error("LINE push failed: 500")];
    await h.tickAfter(3 * MINUTE);
    await h.tickAfter(MINUTE);

    expect(h.pushes).toHaveLength(3);
    expect(h.pushes[2].retryKey).toBe(h.pushes[1].retryKey);
    expect(h.pushes[2].retryKey).not.toBe(h.pushes[0].retryKey);
    expect(h.store.state.reminder).toMatchObject({ sent: 1 });
    expect(h.store.state.announced).toBe(true);
  });
});

describe("runX2dCheck: restock date heads-up", () => {
  it("tells the user when the announced restock date moves", async () => {
    const h = harness([SOLD_OUT, SOLD_OUT, SOLD_OUT_EARLIER, SOLD_OUT_EARLIER]);
    for (let i = 0; i < 4; i++) {
      await h.tickAfter(MINUTE);
    }
    expect(texts(h)).toEqual([
      `eta:${SOLD_OUT.restockEtaMs}:${SOLD_OUT_EARLIER.restockEtaMs}`,
    ]);
    // Informational: no idempotency key, and it is not a restock.
    expect(restockPushes(h)).toHaveLength(0);
    expect(h.store.state.announced).toBe(false);
  });

  it("does not report the date seen on the very first check as a change", async () => {
    const h = harness([SOLD_OUT]);
    await h.tick();
    expect(h.pushes).toHaveLength(0);
  });

  it("is not drawn into a flood when the store alternates between two dates", async () => {
    const flapping = Array.from({ length: 20 }, (_, index) =>
      index % 2 === 0 ? SOLD_OUT : SOLD_OUT_EARLIER
    );
    const h = harness(flapping);
    for (let i = 0; i < 20; i++) {
      await h.tickAfter(MINUTE);
    }
    expect(h.pushes).toHaveLength(1);
    expect(ETA_ALERT_MIN_GAP_MS).toBeGreaterThanOrEqual(30 * MINUTE);
  });
});

describe("runX2dCheck: PLA Matte side check", () => {
  it("sends the restock message before it looks at the filament page", async () => {
    const h = harness([IN_STOCK]);
    await h.tick();
    expect(h.events).toEqual(["observe", "push", "filament"]);
  });

  it("looks at the filament page at most once in 30 minutes", async () => {
    const h = harness([SOLD_OUT]);
    for (let minute = 0; minute < 60; minute++) {
      await h.tickAfter(MINUTE);
    }
    expect(h.filamentCalls).toBe(2);
    expect(FILAMENT_CHECK_INTERVAL_MS).toBe(30 * MINUTE);
  });

  it("leaves the filament page alone while the store is failing", async () => {
    const h = harness([TIMEOUT]);
    for (let minute = 0; minute < 120; minute++) {
      await h.tickAfter(MINUTE);
    }
    expect(h.filamentCalls).toBe(0);
  });

  it("stays quiet about the first reading and reports a later change once", async () => {
    const h = harness([SOLD_OUT]);
    h.filament = [DEAL_ON, DEAL_ON, DEAL_OFF, DEAL_OFF, DEAL_ON];
    const seen: string[][] = [];
    for (let i = 0; i < 5; i++) {
      await h.tickAfter(30 * MINUTE);
      seen.push(texts(h));
    }
    expect(seen[1]).toEqual([]);
    expect(seen[3]).toEqual(["filament:off"]);
    expect(seen[4]).toEqual(["filament:off", "filament:on"]);
  });

  it("keeps the last definite reading when the filament page cannot be read", async () => {
    const h = harness([SOLD_OUT]);
    h.filament = [DEAL_ON, TIMEOUT, DEAL_ON];
    for (let i = 0; i < 3; i++) {
      await h.tickAfter(30 * MINUTE);
    }
    expect(h.pushes).toHaveLength(0);
    expect(h.store.state.filament?.summary).toMatchObject({ dealOn: true });
    expect(h.store.state.filament?.lastDetail).toBeUndefined();
    // And the printer watch itself was not slowed down by the failure.
    expect(h.store.state.failureStreak).toBe(0);
  });

  it("puts the latest filament reading on the restock message", async () => {
    const h = harness([SOLD_OUT, IN_STOCK]);
    await h.tick();
    await h.tickAfter(MINUTE);
    expect(h.contexts).toHaveLength(1);
    expect(h.contexts[0].filament).toMatchObject({
      dealOn: true,
      qualifyingColors: 25,
      at: START,
    });
  });

  it("records an unknown reading without inventing a change", () => {
    const first = applyFilamentObservation({}, DEAL_ON, START);
    expect(first.result).toBeNull();
    const failed = applyFilamentObservation(first.state, TIMEOUT, START + MINUTE);
    expect(failed.result).toBeNull();
    expect(failed.state.filament).toMatchObject({
      checkedAt: START + MINUTE,
      lastDetail: "timeout: no response within 15000 ms",
      summary: { dealOn: true, at: START },
    });
  });
});

describe("load on the store", () => {
  it("makes at most one product-page request a minute, whatever the stock", async () => {
    for (const observations of [[SOLD_OUT], [IN_STOCK], [TIMEOUT]]) {
      const h = harness(observations, { enabled: true, remind: true, updatedAt: 0 });
      // Ticks arriving twice as often as scheduled must not double the load.
      for (let i = 0; i < 240; i++) {
        await h.tickAfter(MINUTE / 2);
      }
      expect(h.observeCalls).toBeLessThanOrEqual(120);
      expect(h.filamentCalls).toBeLessThanOrEqual(4);
    }
  });

  it("answers repeated on-demand checks from LINE at most once per cooldown", () => {
    const first = claimManualCheck({}, START);
    expect(first.result).toBe(true);
    const again = claimManualCheck(first.state, START + 5_000);
    expect(again.result).toBe(false);
    expect(
      claimManualCheck(first.state, START + MANUAL_CHECK_COOLDOWN_MS).result
    ).toBe(true);
  });
});

describe("pure helpers", () => {
  it("claimTick refuses a tick before nextCheckAt, with slack for jitter", () => {
    const state: X2dStateDoc = { nextCheckAt: START + 2 * MINUTE };
    expect(claimTick(state, START + MINUTE, 2 * MINUTE).result).toBe(false);
    // 5 s early is scheduler jitter, not a different tick.
    const claimed = claimTick(state, START + 2 * MINUTE - 5_000, 2 * MINUTE);
    expect(claimed.result).toBe(true);
    expect(claimed.state.nextCheckAt).toBe(START + 4 * MINUTE - 5_000);
  });

  it("backoffMs doubles from the interval and is capped", () => {
    expect(backoffMs(1, MINUTE)).toBe(2 * MINUTE);
    expect(backoffMs(3, MINUTE)).toBe(8 * MINUTE);
    expect(backoffMs(20, MINUTE)).toBe(30 * MINUTE);
    expect(backoffMs(1, MINUTE, 45 * MINUTE)).toBe(45 * MINUTE);
  });

  it("clampX2dInterval keeps the interval between 1 and 60 minutes", () => {
    expect(clampX2dInterval(undefined)).toBe(1);
    expect(clampX2dInterval(0)).toBe(1);
    expect(clampX2dInterval(1)).toBe(1);
    expect(clampX2dInterval(999)).toBe(60);
    expect(clampX2dInterval(NaN)).toBe(1);
  });

  it("the budget is 144,000 yen inclusive", () => {
    expect(X2D_TARGET.maxPriceYen).toBe(144_000);
    expect(IN_STOCK.priceYen).toBe(144_000);
    const h = applyObservation({}, IN_STOCK, START, PLAIN, () => "k");
    expect(h.state.pending?.withinBudget).toBe(true);
    const over = applyObservation({}, OVER_BUDGET, START, PLAIN, () => "k");
    expect(over.state.pending?.withinBudget).toBe(false);
  });
});

describe("observations used above", () => {
  it("are what their names say", () => {
    expect(SOLD_OUT.availability).toBe("sold_out");
    expect(IN_STOCK.availability).toBe("orderable");
    expect(OVER_BUDGET.priceYen).toBe(150_000);
    expect(PREORDER.availability).toBe("preorder");
    expect(SINGLE_ONLY.availability).toBe("sold_out");
    expect(vi.isMockFunction(observe)).toBe(false);
  });
});
