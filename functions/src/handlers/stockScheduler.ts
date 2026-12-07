/**
 * Stock watch scheduler.
 *
 * A separate function from `watchScheduler` on purpose: the sauna watch may be
 * switched off or in its night pause, and neither may stop this one. It ticks
 * every minute and decides, item by item, whether a check is due. With nothing
 * switched on it costs one query per tick.
 *
 * The one-minute schedule is also the ceiling on how often a store is asked:
 * an item is checked at most once per tick, a tick makes a bounded number of
 * requests (see stockWatch.ts) and never retries within the tick.
 */

import { randomUUID } from "node:crypto";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { defineSecret } from "firebase-functions/params";
import { logger } from "firebase-functions/v2";
import {
  LineApiError,
  fetchStockObservation,
  firestoreStockStore,
  getLineTarget,
  pushMessage,
  runStockTick,
  stockDegradedMessage,
  stockEtaChangeMessage,
  stockNotification,
} from "../lib/index.js";

// The same secret the sauna watch uses; nothing new to configure.
const lineChannelAccessToken = defineSecret("LINE_CHANNEL_ACCESS_TOKEN");

export const stockScheduler = onSchedule(
  {
    schedule: "every 1 minutes",
    timeZone: "Asia/Tokyo",
    secrets: [lineChannelAccessToken],
    region: "asia-northeast1",
    // Up to three page requests of 15 s each, plus the pushes.
    timeoutSeconds: 120,
    retryCount: 0,
    // One instance at a time; the lease in the item state covers what this cannot.
    maxInstances: 1,
  },
  async () => {
    // A secret that failed to load resolves to "" rather than throwing.
    const accessToken = lineChannelAccessToken.value();
    if (!accessToken) {
      logger.error("LINE_CHANNEL_ACCESS_TOKEN is not available, skipping stock watch");
      return;
    }

    try {
      await runStockTick({
        now: () => Date.now(),
        store: firestoreStockStore(),
        observe: (item) => fetchStockObservation(item),
        getRecipient: async () => (await getLineTarget())?.userId ?? null,
        push: async (userId, message, retryKey) => {
          try {
            await pushMessage(accessToken, userId, message, { retryKey });
            return "delivered";
          } catch (err) {
            // 409 on a retry key: an earlier attempt was accepted after all.
            if (retryKey && err instanceof LineApiError && err.status === 409) {
              return "duplicate";
            }
            throw err;
          }
        },
        buildNotification: (item, observation, { checkedAt, ...options }) =>
          stockNotification(item, observation, checkedAt, options),
        buildDegradedMessage: stockDegradedMessage,
        buildEtaChangeMessage: (item, _observation, from, to, checkedAt) =>
          stockEtaChangeMessage(item, from, to, checkedAt),
        newRetryKey: randomUUID,
        log: (level, message, data) => logger[level](message, data ?? {}),
      });
    } catch (err) {
      logger.error("Stock scheduler error", {
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }
);
