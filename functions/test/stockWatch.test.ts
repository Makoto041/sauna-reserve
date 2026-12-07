import { describe, it, expect } from "vitest";
import type {
  LineMessage,
  StockItemDoc,
  StockStateDoc,
} from "../src/types/index.js";
import { observeBambuBulk, observeBambuVariant } from "../src/lib/stockBambu.js";
import type {
  BulkKnown,
  StockObservation,
  StockUnknown,
  VariantKnown,
} from "../src/lib/stockPage.js";
import {
  DEGRADED_AFTER_MS,
  ETA_ALERT_MIN_GAP_MS,
  MANUAL_FETCH_COOLDOWN_MS,
  MAX_FETCHES_PER_HOST_PER_TICK,
  MAX_FETCHES_PER_TICK,
  MAX_REMINDERS,
  REMINDER_INTERVAL_MS,
  acknowledgeReminder,
  applyObservation,
  backoffMs,
  claimManualFetch,
  claimTick,
  clampStockInterval,
  completeNotification,
  runStockTick,
  statusOf,
  type ItemOutcome,
  type NotificationContext,
  type PushResult,
  type StockDeps,
  type StockStore,
  type TickResult,
} from "../src/lib/stockWatch.js";
import {
  CAPTURED,
  COMBO_TARGET,
  PLA_ITEM,
  PLA_MATTE,
  PLA_MATTE_URL,
  SIX_FOR_35,
  X2D_ITEM,
  X2D_URL,
  comboInStock,
  comboPreorder,
  onlySingleInStock,
} from "./helpers/bambuFixture.js";

const MINUTE = 60_000;
/** 2026-12-09 03:00 JST: inside the monitoring period, in the small hours. */
const START = Date.parse("2026-12-09T03:00:00+09:00");
/** The Combo's sale ended on 2026-12-10 23:59 JST. */
const DEADLINE = Date.parse("2026-12-11T00:00:00+09:00");

function observe(html: string): StockObservation {
  return observeBambuVariant(html, X2D_URL, COMBO_TARGET);
}

const SOLD_OUT = observe(CAPTURED) as VariantKnown;
const IN_STOCK = observe(comboInStock()) as VariantKnown;
const OVER_BUDGET = observe(comboInStock(CAPTURED, 150_000)) as VariantKnown;
const PREORDER = observe(comboPreorder()) as VariantKnown;
const SINGLE_ONLY = observe(onlySingleInStock()) as VariantKnown;
const TIMEOUT: StockUnknown = {
  kind: "unknown",
  reason: "timeout",
  detail: "no response within 15000 ms",
};
/** The same sold-out page with the announced restock date moved a day earlier. */
const SOLD_OUT_EARLIER: VariantKnown = {
  ...SOLD_OUT,
  restockEtaMs: (SOLD_OUT.restockEtaMs ?? 0) - 24 * 60 * 60_000,
};
/** PLA Matte as it was on 2026-12-07: six get 35% off, on everything orderable. */
const DEAL_ON = observeBambuBulk(PLA_MATTE, PLA_MATTE_URL, SIX_FOR_35) as BulkKnown;
const DEAL_OFF: BulkKnown = {
  ...DEAL_ON,
  dealOn: false,
  qualifyingSkus: 0,
  unitPrices: [],
};
/** The options most pure-function tests use: 2-minute interval, the Combo's budget. */
const PLAIN = { intervalMs: 2 * 60_000, remind: false, maxPriceYen: 144_000 };

/** The Combo item as first used: budget 144,000 yen, until the sale ends. */
const COMBO: StockItemDoc = { ...X2D_ITEM, deadlineMs: DEADLINE };

/** In-memory stand-in for stockItems and stockStates. */
function memoryStore(items: StockItemDoc[]) {
  const store = {
    items: new Map(items.map((item) => [item.id, item])),
    states: new Map<string, StockStateDoc>(),
    async listEnabled() {
      return [...store.items.values()].filter((item) => item.enabled);
    },
    async disable(id: string, reason: string) {
      const item = store.items.get(id);
      if (item) {
        store.items.set(id, { ...item, enabled: false, endedReason: reason });
      }
    },
    async getState(id: string) {
      return store.states.get(id) ?? {};
    },
    async updateState<T>(
      id: string,
      update: (state: StockStateDoc) => { state: StockStateDoc; result: T }
    ): Promise<T> {
      const { state, result } = update(store.states.get(id) ?? {});
      store.states.set(id, state);
      return result;
    },
  };
  return store satisfies StockStore;
}

/** What one tick did to the first item, in the terms the tests speak. */
interface TickView {
  outcome: TickResult["outcome"] | ItemOutcome;
  push?: PushResult;
  tick: TickResult;
}

interface Harness {
  store: ReturnType<typeof memoryStore>;
  clock: { now: number };
  /** What each item's page shows on successive checks; the last entry repeats. */
  script: Map<string, StockObservation[]>;
  /** Requests made, as item ids, in order. */
  requests: string[];
  observeCalls: number;
  /** Network-facing calls in the order they happened. */
  events: string[];
  /** What each notification was built from. */
  contexts: NotificationContext[];
  pushes: Array<{ userId: string; message: LineMessage; retryKey?: string }>;
  /** The check time each notification was built with. */
  messageTimes: number[];
  /** Result of the next pushes, consumed in order; default "delivered". */
  pushScript: Array<"delivered" | "duplicate" | Error>;
  recipient: string | null;
  deps: StockDeps;
  /** The first item and its state. */
  readonly item: StockItemDoc;
  readonly state: StockStateDoc;
  /** Runs one tick at the current time. */
  tick: () => Promise<TickView>;
  /** Advances the clock, then runs one tick. */
  tickAfter: (ms: number) => Promise<TickView>;
}

/**
 * @param observations - What the first item's page shows on successive checks
 * @param items - Overrides for the Combo item, a full list of items, or null
 *   for "nothing registered"
 */
function harness(
  observations: StockObservation[],
  items: Partial<StockItemDoc> | StockItemDoc[] | null = {}
): Harness {
  let keys = 0;
  const list =
    items === null ? [] : Array.isArray(items) ? items : [{ ...COMBO, ...items }];
  const firstId = list[0]?.id ?? "1";
  const view = async (): Promise<TickView> => {
    const tick = await runStockTick(h.deps);
    const first = tick.items.find((result) => result.id === firstId);
    return {
      outcome: tick.outcome === "ran" && first ? first.outcome : tick.outcome,
      push: first?.push,
      tick,
    };
  };
  const h: Harness = {
    store: memoryStore(list),
    clock: { now: START },
    script: new Map([[firstId, observations]]),
    requests: [],
    observeCalls: 0,
    events: [],
    contexts: [],
    pushes: [],
    messageTimes: [],
    pushScript: [],
    recipient: "U-test",
    deps: undefined as unknown as StockDeps,
    get item() {
      return h.store.items.get(firstId) as StockItemDoc;
    },
    get state() {
      return h.store.states.get(firstId) ?? {};
    },
    tick: view,
    tickAfter: (ms) => {
      h.clock.now += ms;
      return view();
    },
  };
  h.deps = {
    now: () => h.clock.now,
    store: h.store,
    observe: async (item) => {
      const script = h.script.get(item.id) ?? [TIMEOUT];
      const seen = h.requests.filter((id) => id === item.id).length;
      h.requests.push(item.id);
      h.observeCalls++;
      h.events.push("observe");
      return script[Math.min(seen, script.length - 1)];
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
    buildNotification: (item, observation, context) => {
      h.messageTimes.push(context.checkedAt);
      h.contexts.push(context);
      const price = observation.target === "variant" ? observation.priceYen : "-";
      return {
        type: "text",
        text: `${context.reason}:${statusOf(observation)}:${price}`,
      };
    },
    buildDegradedMessage: (_item, detail) => ({ type: "text", text: `degraded:${detail}` }),
    buildEtaChangeMessage: (_item, _observation, from, to) => ({
      type: "text",
      text: `eta:${from}:${to}`,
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

describe("runStockTick: when to notify", () => {
  it("notifies once when the Combo is already orderable on the first check", async () => {
    const h = harness([IN_STOCK]);
    const result = await h.tick();

    expect(result).toMatchObject({ outcome: "checked", push: "delivered" });
    expect(texts(h)).toEqual(["restock:orderable:144000"]);
    expect(h.pushes[0].userId).toBe("U-test");
    expect(h.state.announced).toBe(true);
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
    expect(h.state.lastOutcome).toBe("sold_out");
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
    expect(h.state).toMatchObject({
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

describe("runStockTick: LINE delivery", () => {
  it("retries a failed push on the next check with the same retry key", async () => {
    const h = harness([IN_STOCK]);
    h.pushScript = [new Error("LINE push failed: 500 - oops")];

    const first = await h.tick();
    expect(first.push).toBe("failed");
    expect(h.state.announced).toBeFalsy();

    const second = await h.tickAfter(2 * MINUTE);
    expect(second.push).toBe("delivered");
    expect(h.pushes).toHaveLength(2);
    expect(h.pushes[1].retryKey).toBe(h.pushes[0].retryKey);

    await h.tickAfter(2 * MINUTE);
    expect(h.pushes).toHaveLength(2);
    expect(h.state.announced).toBe(true);
    expect(h.state.pending).toBeUndefined();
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
    expect(h.state.announced).toBe(true);
  });

  it("accepts LINE's 'already delivered' answer instead of sending again", async () => {
    // First attempt timed out on our side but LINE had accepted it.
    const h = harness([IN_STOCK]);
    h.pushScript = [new Error("The operation timed out"), "duplicate"];
    await h.tick();
    const second = await h.tickAfter(2 * MINUTE);

    expect(second.push).toBe("duplicate");
    expect(h.state.announced).toBe(true);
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
    expect(h.state.pending).toBeUndefined();
  });

  it("skips the check when nobody is registered", async () => {
    const h = harness([IN_STOCK]);
    h.recipient = null;
    expect((await h.tick()).outcome).toBe("no_recipient");
    expect(h.observeCalls).toBe(0);
    expect(h.pushes).toHaveLength(0);
  });
});

describe("runStockTick: concurrent runs", () => {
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
    const state: StockStateDoc = { announced: false };
    expect(
      completeNotification(state, "stale-key", "delivered", true, START).state
    ).toBe(state);
  });
});

describe("runStockTick: schedule, backoff and deadline", () => {
  it("checks at the configured interval, not on every tick", async () => {
    const h = harness([SOLD_OUT], { intervalMinutes: 2 });
    for (let i = 0; i < 10; i++) {
      await h.tickAfter(MINUTE);
    }
    expect(h.observeCalls).toBe(5);
  });

  it("does nothing while disabled", async () => {
    const h = harness([IN_STOCK], { enabled: false });
    expect((await h.tick()).outcome).toBe("idle");
    expect(h.observeCalls).toBe(0);
    expect(h.state).toEqual({});
  });

  it("does nothing when nothing is registered", async () => {
    const h = harness([IN_STOCK], null);
    expect((await h.tick()).outcome).toBe("idle");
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
    expect(h.item).toMatchObject({ enabled: false, endedReason: "deadline" });
    expect((await h.tickAfter(MINUTE)).outcome).toBe("idle");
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
    const limited: StockUnknown = {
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
    expect(h.state).toMatchObject({ failureStreak: 0, lastOutcome: "sold_out" });
    expect(h.state.failureSince).toBeUndefined();
    expect((await h.tickAfter(2 * MINUTE)).outcome).toBe("checked");
  });

  it("records why the last attempt was unknown, and keeps the last known reading", async () => {
    const h = harness([SOLD_OUT, TIMEOUT]);
    await h.tick();
    await h.tickAfter(2 * MINUTE);
    expect(h.state).toMatchObject({
      lastOutcome: "unknown",
      lastDetail: "timeout: no response within 15000 ms",
      failureStreak: 1,
      lastKnown: { status: "sold_out", priceYen: 144_000 },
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
    expect(h.state.failureSince).toBeLessThanOrEqual(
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

describe("runStockTick: reminders (opt-in)", () => {
  const REMIND = { remind: true };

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

    const acknowledged = await h.store.updateState("1", (state) =>
      acknowledgeReminder(state, h.clock.now)
    );
    expect(acknowledged).toBe(true);
    for (let minute = 0; minute < 20; minute++) {
      await h.tickAfter(MINUTE);
    }
    expect(h.pushes).toHaveLength(2);
    // Nothing left to acknowledge the second time.
    expect(acknowledgeReminder(h.state, h.clock.now).result).toBe(false);
  });

  it("reminds again for a new restock after an acknowledged one sold out", async () => {
    const h = harness([IN_STOCK, SOLD_OUT, IN_STOCK], REMIND);
    await h.tick();
    await h.store.updateState("1", (state) => acknowledgeReminder(state, h.clock.now));
    await h.tickAfter(MINUTE); // sold out
    expect(h.state.reminder).toBeUndefined();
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
    expect(h.state.reminder).toMatchObject({ sent: 1 });
    expect(h.state.announced).toBe(true);
  });
});

describe("runStockTick: restock date heads-up", () => {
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
    expect(h.state.announced).toBe(false);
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

describe("runStockTick: a quantity discount", () => {
  it("notifies once when the discount is on, and again after it was clearly off", async () => {
    const h = harness([DEAL_ON, DEAL_ON, DEAL_OFF, DEAL_ON, DEAL_ON], [PLA_ITEM]);
    for (let i = 0; i < 5; i++) {
      await h.tickAfter(MINUTE);
    }
    expect(texts(h)).toEqual(["restock:deal_on:-", "restock:deal_on:-"]);
    expect(h.state.lastKnown).toMatchObject({
      status: "deal_on",
      priceYen: null,
      bulk: { orderableSkus: 31, qualifyingSkus: 31 },
    });
  });

  it("stays quiet while the discount is off or cannot be read", async () => {
    const h = harness([DEAL_OFF, TIMEOUT, DEAL_OFF], [PLA_ITEM]);
    for (let i = 0; i < 3; i++) {
      await h.tickAfter(30 * MINUTE);
    }
    expect(restockPushes(h)).toHaveLength(0);
    expect(h.state.lastOutcome).toBe("deal_off");
  });

  it("has no price limit: it never counts as over budget", () => {
    const first = applyObservation({}, DEAL_ON, START, PLAIN, () => "k");
    expect(first.state.pending?.withinBudget).toBe(true);
  });
});

describe("runStockTick: several items", () => {
  const SECOND: StockItemDoc = {
    ...COMBO,
    id: "2",
    label: "X2D",
    target: { type: "variant", skuId: "s2", name: "X2D" },
  };
  const THIRD: StockItemDoc = { ...SECOND, id: "3" };
  const FOURTH: StockItemDoc = { ...SECOND, id: "4" };

  it("keeps the items apart: each has its own state and its own notification", async () => {
    const h = harness([IN_STOCK], [COMBO, PLA_ITEM]);
    h.script.set("2", [DEAL_OFF, DEAL_ON]);
    await h.tick();
    expect(texts(h)).toEqual(["restock:orderable:144000"]);
    await h.tickAfter(MINUTE);
    expect(texts(h)).toEqual(["restock:orderable:144000", "restock:deal_on:-"]);
    expect(h.store.states.get("1")?.announced).toBe(true);
    expect(h.store.states.get("2")?.announced).toBe(true);
    expect(h.pushes[0].retryKey).not.toBe(h.pushes[1].retryKey);
  });

  it("does not let one item's outage slow another down", async () => {
    const h = harness([TIMEOUT], [COMBO, PLA_ITEM]);
    h.script.set("2", [DEAL_OFF]);
    for (let minute = 0; minute < 30; minute++) {
      await h.tickAfter(MINUTE);
    }
    const checks = (id: string) => h.requests.filter((item) => item === id).length;
    expect(checks("2")).toBe(30);
    expect(checks("1")).toBeLessThan(8);
  });

  it("only asks about items that are switched on", async () => {
    const h = harness([SOLD_OUT], [COMBO, { ...PLA_ITEM, enabled: false }]);
    await h.tick();
    expect(h.requests).toEqual(["1"]);
  });

  it("makes a bounded number of requests to one host per tick", async () => {
    const h = harness([SOLD_OUT], [COMBO, SECOND, THIRD, FOURTH]);
    for (const id of ["2", "3", "4"]) {
      h.script.set(id, [SOLD_OUT]);
    }
    const first = await h.tick();
    expect(h.requests).toHaveLength(MAX_FETCHES_PER_HOST_PER_TICK);
    expect(first.tick.items.map((item) => item.outcome)).toEqual([
      "checked",
      "checked",
      "deferred",
      "deferred",
    ]);
    expect(MAX_FETCHES_PER_HOST_PER_TICK).toBeLessThanOrEqual(MAX_FETCHES_PER_TICK);
  });

  it("serves the items that had to wait first on the next tick", async () => {
    const h = harness([SOLD_OUT], [COMBO, SECOND, THIRD, FOURTH]);
    for (const id of ["2", "3", "4"]) {
      h.script.set(id, [SOLD_OUT]);
    }
    await h.tick();
    await h.tickAfter(MINUTE);
    expect(h.requests).toEqual(["1", "2", "3", "4"]);
    // Over time everyone is checked equally often.
    for (let minute = 0; minute < 58; minute++) {
      await h.tickAfter(MINUTE);
    }
    const counts = ["1", "2", "3", "4"].map(
      (id) => h.requests.filter((item) => item === id).length
    );
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
    expect(h.requests).toHaveLength(60 * MAX_FETCHES_PER_HOST_PER_TICK);
  });

  it("switches off only the item whose deadline has passed", async () => {
    const h = harness([SOLD_OUT], [COMBO, { ...PLA_ITEM }]);
    h.script.set("2", [DEAL_OFF]);
    h.clock.now = DEADLINE;
    const result = await h.tick();
    expect(result.tick.items).toMatchObject([
      { id: "1", outcome: "expired" },
      { id: "2", outcome: "checked" },
    ]);
    expect(h.requests).toEqual(["2"]);
    expect(h.store.items.get("1")).toMatchObject({ enabled: false, endedReason: "deadline" });
    expect(h.store.items.get("2")?.enabled).toBe(true);
  });

  it("watches without a deadline for as long as it is switched on", async () => {
    const h = harness([SOLD_OUT], [{ ...COMBO, deadlineMs: undefined }]);
    h.clock.now = DEADLINE + 365 * 24 * 60 * MINUTE;
    expect((await h.tick()).outcome).toBe("checked");
  });
});

describe("load on the store", () => {
  it("checks an item at most once a minute, whatever the stock", async () => {
    for (const observations of [[SOLD_OUT], [IN_STOCK], [TIMEOUT]]) {
      const h = harness(observations, { remind: true });
      // Ticks arriving twice as often as scheduled must not double the load.
      for (let i = 0; i < 240; i++) {
        await h.tickAfter(MINUTE / 2);
      }
      expect(h.observeCalls).toBeLessThanOrEqual(120);
    }
  });

  it("answers repeated on-demand requests from LINE at most once per cooldown", () => {
    const first = claimManualFetch({}, START);
    expect(first.result).toBe(true);
    const again = claimManualFetch(first.state, START + 5_000);
    expect(again.result).toBe(false);
    expect(
      claimManualFetch(first.state, START + MANUAL_FETCH_COOLDOWN_MS).result
    ).toBe(true);
  });
});

describe("pure helpers", () => {
  it("claimTick refuses a tick before nextCheckAt, with slack for jitter", () => {
    const state: StockStateDoc = { nextCheckAt: START + 2 * MINUTE };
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

  it("clampStockInterval keeps the interval between 1 and 60 minutes", () => {
    expect(clampStockInterval(undefined)).toBe(1);
    expect(clampStockInterval(0)).toBe(1);
    expect(clampStockInterval(1)).toBe(1);
    expect(clampStockInterval(999)).toBe(60);
    expect(clampStockInterval(NaN)).toBe(1);
  });

  it("the budget is 144,000 yen inclusive", () => {
    expect(COMBO.maxPriceYen).toBe(144_000);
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
  });
});
