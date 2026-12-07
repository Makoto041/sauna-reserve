/**
 * Firestore persistence for the X2D Combo restock watch.
 *
 * Lives in `x2d/config` and `x2d/state`, apart from the sauna watch's
 * `watch/*` documents, so neither feature can pause, throttle or overwrite
 * the other.
 */

import { getFirestore } from "firebase-admin/firestore";
import type { X2dConfigDoc, X2dStateDoc } from "../types/index.js";
import type { X2dStore } from "./x2dWatch.js";

const X2D_CONFIG_PATH = "x2d/config";
const X2D_STATE_PATH = "x2d/state";

export async function getX2dConfig(): Promise<X2dConfigDoc | null> {
  const doc = await getFirestore().doc(X2D_CONFIG_PATH).get();
  return doc.exists ? (doc.data() as X2dConfigDoc) : null;
}

export async function getX2dState(): Promise<X2dStateDoc | null> {
  const doc = await getFirestore().doc(X2D_STATE_PATH).get();
  return doc.exists ? (doc.data() as X2dStateDoc) : null;
}

/** Reads, transforms and writes x2d/state in one transaction. */
export async function updateX2dState<T>(
  update: (state: X2dStateDoc) => { state: X2dStateDoc; result: T }
): Promise<T> {
  const db = getFirestore();
  const ref = db.doc(X2D_STATE_PATH);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const current = (snapshot.exists ? snapshot.data() : {}) as X2dStateDoc;
    const { state, result } = update(current);
    if (state !== current) {
      // A full overwrite: fields removed by the update must actually go away.
      transaction.set(ref, state);
    }
    return result;
  });
}

/**
 * Switches the watch on or off.
 *
 * Turning it on also clears any backoff left over from earlier failures, so
 * the first check happens on the next tick instead of up to 30 minutes later.
 * What has already been announced is kept: re-enabling during the same
 * availability must not send the same news twice.
 */
export async function setX2dEnabled(enabled: boolean): Promise<void> {
  const db = getFirestore();
  // A plain set, not merge: `endedReason` from an earlier automatic stop must
  // not survive a manual restart. The user's settings are carried over.
  const previous = await getX2dConfig();
  const config: X2dConfigDoc = {
    enabled,
    ...(previous?.intervalMinutes !== undefined
      ? { intervalMinutes: previous.intervalMinutes }
      : {}),
    ...(previous?.remind !== undefined ? { remind: previous.remind } : {}),
    updatedAt: Date.now(),
  };
  await db.doc(X2D_CONFIG_PATH).set(config);
  if (enabled) {
    await updateX2dState((state) => {
      const next: X2dStateDoc = { ...state, nextCheckAt: 0, failureStreak: 0 };
      delete next.failureSince;
      delete next.degradedAlerted;
      return { state: next, result: undefined };
    });
  }
}

export async function setX2dIntervalMinutes(minutes: number): Promise<void> {
  await getFirestore()
    .doc(X2D_CONFIG_PATH)
    .set({ intervalMinutes: minutes, updatedAt: Date.now() }, { merge: true });
}

export async function setX2dRemind(remind: boolean): Promise<void> {
  await getFirestore()
    .doc(X2D_CONFIG_PATH)
    .set({ remind, updatedAt: Date.now() }, { merge: true });
}

/** The store handed to `runX2dCheck` in production. */
export function firestoreX2dStore(): X2dStore {
  return {
    getConfig: getX2dConfig,
    async disable(reason: string): Promise<void> {
      await getFirestore()
        .doc(X2D_CONFIG_PATH)
        .set(
          { enabled: false, endedReason: reason, updatedAt: Date.now() },
          { merge: true }
        );
    },
    updateState: updateX2dState,
  };
}
