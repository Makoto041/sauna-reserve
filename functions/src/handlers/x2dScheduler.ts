/**
 * X2D Combo restock scheduler.
 *
 * A separate function from `watchScheduler` on purpose: the sauna watch may be
 * switched off or in its night pause, and neither may stop this one. It ticks
 * every minute and decides from `x2d/config` / `x2d/state` whether a check is
 * due. Outside the monitoring period it costs one document read per tick.
 *
 * The one-minute schedule is also the ceiling on how often the store is asked:
 * a tick makes at most one request for the product page (plus, twice an hour,
 * one for the filament page) and never retries within the tick.
 */

import { randomUUID } from "node:crypto";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { defineSecret } from "firebase-functions/params";
import { logger } from "firebase-functions/v2";
import {
  LineApiError,
  fetchFilamentObservation,
  fetchX2dObservation,
  firestoreX2dStore,
  getLineTarget,
  pushMessage,
  runX2dCheck,
  x2dDegradedMessage,
  x2dEtaChangeMessage,
  x2dFilamentChangeMessage,
  x2dRestockMessage,
} from "../lib/index.js";

// The same secret the sauna watch uses; nothing new to configure.
const lineChannelAccessToken = defineSecret("LINE_CHANNEL_ACCESS_TOKEN");

export const x2dScheduler = onSchedule(
  {
    schedule: "every 1 minutes",
    timeZone: "Asia/Tokyo",
    secrets: [lineChannelAccessToken],
    region: "asia-northeast1",
    timeoutSeconds: 60,
    retryCount: 0,
    // One instance at a time; the lease in x2d/state covers what this cannot.
    maxInstances: 1,
  },
  async () => {
    // A secret that failed to load resolves to "" rather than throwing.
    const accessToken = lineChannelAccessToken.value();
    if (!accessToken) {
      logger.error("LINE_CHANNEL_ACCESS_TOKEN is not available, skipping X2D check");
      return;
    }

    try {
      await runX2dCheck({
        now: () => Date.now(),
        store: firestoreX2dStore(),
        observe: () => fetchX2dObservation(),
        observeFilament: () => fetchFilamentObservation(),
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
        buildRestockMessage: (observation, { checkedAt, ...options }) =>
          x2dRestockMessage(observation, checkedAt, options),
        buildDegradedMessage: x2dDegradedMessage,
        buildEtaChangeMessage: x2dEtaChangeMessage,
        buildFilamentChangeMessage: x2dFilamentChangeMessage,
        newRetryKey: randomUUID,
        log: (level, message, data) => logger[level](message, data ?? {}),
      });
    } catch (err) {
      logger.error("X2D scheduler error", {
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }
);
