import { describe, it, expect, vi } from "vitest";
import type { LineMessage, X2dConfigDoc, X2dStateDoc } from "../src/types/index.js";
import {
  X2D_TARGET,
  parseX2dPage,
  type X2dKnown,
  type X2dObservation,
  type X2dUnknown,
} from "../src/lib/x2dPage.js";
import {
  DEGRADED_AFTER_MS,
  applyObservation,
  backoffMs,
  claimTick,
  clampX2dInterval,
  completeNotification,
  runX2dCheck,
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
      return h.observations[index];
    },
    getRecipient: async () => h.recipient,
    push: async (userId, message, retryKey) => {
      h.pushes.push({ userId, message, retryKey });
      const scripted = h.pushScript.shift() ?? "delivered";
      if (scripted instanceof Error) {
        throw scripted;
      }
      return scripted;
    },
    buildRestockMessage: (observation, checkedAt, reason) => {
      h.messageTimes.push(checkedAt);
      return {
        type: "text",
        text: `${reason}:${observation.availability}:${observation.priceYen}`,
      };
    },
    buildDegradedMessage: (detail) => ({ type: "text", text: `degraded:${detail}` }),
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
    const first = applyObservation({}, IN_STOCK, START, 2 * MINUTE, () => "key-a");
    expect(first.result.notify).toEqual({
      retryKey: "key-a",
      reason: "restock",
      checkedAt: START,
    });

    const second = applyObservation(
      first.state,
      IN_STOCK,
      START + 5_000,
      2 * MINUTE,
      () => "key-b"
    );
    expect(second.result.notify).toBeNull();
    expect(second.state.pending?.retryKey).toBe("key-a");
  });

  it("lets a later run take over with the same key once a stuck send's lease expires", () => {
    const first = applyObservation({}, IN_STOCK, START, 2 * MINUTE, () => "key-a");
    const later = applyObservation(
      first.state,
      IN_STOCK,
      START + 2 * MINUTE,
      2 * MINUTE,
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
    // 2-minute interval: 4, 8, 16, then capped at 30 minutes.
    expect(gaps.slice(1, 6)).toEqual([4, 8, 16, 30, 30]);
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
    expect(clampX2dInterval(undefined)).toBe(2);
    expect(clampX2dInterval(0)).toBe(1);
    expect(clampX2dInterval(1)).toBe(1);
    expect(clampX2dInterval(999)).toBe(60);
    expect(clampX2dInterval(NaN)).toBe(2);
  });

  it("the budget is 144,000 yen inclusive", () => {
    expect(X2D_TARGET.maxPriceYen).toBe(144_000);
    expect(IN_STOCK.priceYen).toBe(144_000);
    const h = applyObservation({}, IN_STOCK, START, MINUTE, () => "k");
    expect(h.state.pending?.withinBudget).toBe(true);
    const over = applyObservation({}, OVER_BUDGET, START, MINUTE, () => "k");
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
