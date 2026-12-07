/**
 * Firestore persistence for the stock watch.
 *
 * - stockItems/{id}   what to watch (written by the LINE commands)
 * - stockStates/{id}  what the scheduler knows about it
 * - stock/meta        bookkeeping for on-demand requests from LINE
 *
 * All apart from the sauna watch's `watch/*` documents, so neither feature can
 * pause, throttle or overwrite the other.
 */

import { FieldValue, getFirestore } from "firebase-admin/firestore";
import type {
  StockItemDoc,
  StockMetaDoc,
  StockStateDoc,
} from "../types/index.js";
import {
  planStockItem,
  type AddStockItemResult,
  type NewStockItem,
  type StockItemPatch,
} from "./stockCommands.js";
import type { StockStore } from "./stockWatch.js";

const ITEMS = "stockItems";
const STATES = "stockStates";
const META_PATH = "stock/meta";

function byId(a: StockItemDoc, b: StockItemDoc): number {
  return Number(a.id) - Number(b.id);
}

export async function listStockItems(): Promise<StockItemDoc[]> {
  const snapshot = await getFirestore().collection(ITEMS).get();
  return snapshot.docs.map((doc) => doc.data() as StockItemDoc).sort(byId);
}

export async function getStockItem(id: string): Promise<StockItemDoc | null> {
  const doc = await getFirestore().collection(ITEMS).doc(id).get();
  return doc.exists ? (doc.data() as StockItemDoc) : null;
}

export async function getStockState(id: string): Promise<StockStateDoc> {
  const doc = await getFirestore().collection(STATES).doc(id).get();
  return doc.exists ? (doc.data() as StockStateDoc) : {};
}

/** Reads, transforms and writes one item's state in one transaction. */
export async function updateStockState<T>(
  id: string,
  update: (state: StockStateDoc) => { state: StockStateDoc; result: T }
): Promise<T> {
  const db = getFirestore();
  const ref = db.collection(STATES).doc(id);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const current = (snapshot.exists ? snapshot.data() : {}) as StockStateDoc;
    const { state, result } = update(current);
    if (state !== current) {
      // A full overwrite: fields removed by the update must actually go away.
      transaction.set(ref, state);
    }
    return result;
  });
}

/** Reads, transforms and writes stock/meta in one transaction. */
export async function updateStockMeta<T>(
  update: (meta: StockMetaDoc) => { state: StockMetaDoc; result: T }
): Promise<T> {
  const db = getFirestore();
  const ref = db.doc(META_PATH);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const current = (snapshot.exists ? snapshot.data() : {}) as StockMetaDoc;
    const { state, result } = update(current);
    if (state !== current) {
      transaction.set(ref, state);
    }
    return result;
  });
}

export async function getStockMeta(): Promise<StockMetaDoc> {
  const doc = await getFirestore().doc(META_PATH).get();
  return doc.exists ? (doc.data() as StockMetaDoc) : {};
}

/**
 * Registers an item under the smallest free number.
 *
 * In a transaction, so two taps on 「監視する」 cannot create two items or
 * hand out the same number twice.
 */
export async function addStockItem(
  draft: NewStockItem
): Promise<AddStockItemResult> {
  const db = getFirestore();
  const collection = db.collection(ITEMS);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(collection);
    const items = snapshot.docs.map((doc) => doc.data() as StockItemDoc);
    const result = planStockItem(items, draft, Date.now());
    if (result.status !== "added") {
      return result;
    }
    const { item } = result;
    transaction.set(collection.doc(item.id), item);
    // A number may be reused after a delete; its old state must not be.
    transaction.delete(db.collection(STATES).doc(item.id));
    return result;
  });
}

/** @returns false when there is no such item */
export async function updateStockItem(
  id: string,
  patch: StockItemPatch
): Promise<boolean> {
  const ref = getFirestore().collection(ITEMS).doc(id);
  const fields: Record<string, unknown> = { updatedAt: Date.now() };
  for (const [key, value] of Object.entries(patch)) {
    fields[key] = value === null ? FieldValue.delete() : value;
  }
  try {
    await ref.update(fields);
    return true;
  } catch (err) {
    // update() rejects with NOT_FOUND (gRPC code 5) for a missing document.
    if ((err as { code?: unknown }).code === 5) {
      return false;
    }
    throw err;
  }
}

/**
 * Switches one item on or off.
 *
 * Turning it on also clears any backoff left over from earlier failures, so
 * the first check happens on the next tick instead of up to 30 minutes later.
 * What has already been announced is kept: re-enabling during the same
 * availability must not send the same news twice.
 *
 * @returns false when there is no such item
 */
export async function setStockItemEnabled(
  id: string,
  enabled: boolean
): Promise<boolean> {
  const ref = getFirestore().collection(ITEMS).doc(id);
  try {
    await ref.update({
      enabled,
      // An earlier automatic stop must not outlive a manual restart.
      endedReason: FieldValue.delete(),
      updatedAt: Date.now(),
    });
  } catch (err) {
    if ((err as { code?: unknown }).code === 5) {
      return false;
    }
    throw err;
  }
  if (enabled) {
    await updateStockState(id, (state) => {
      const next: StockStateDoc = { ...state, nextCheckAt: 0, failureStreak: 0 };
      delete next.failureSince;
      delete next.degradedAlerted;
      return { state: next, result: undefined };
    });
  }
  return true;
}

export async function deleteStockItem(id: string): Promise<void> {
  const db = getFirestore();
  const batch = db.batch();
  batch.delete(db.collection(ITEMS).doc(id));
  batch.delete(db.collection(STATES).doc(id));
  await batch.commit();
}

/** The store handed to `runStockTick` in production. */
export function firestoreStockStore(): StockStore {
  return {
    async listEnabled(): Promise<StockItemDoc[]> {
      const snapshot = await getFirestore()
        .collection(ITEMS)
        .where("enabled", "==", true)
        .get();
      return snapshot.docs.map((doc) => doc.data() as StockItemDoc).sort(byId);
    },
    async disable(id: string, reason: string): Promise<void> {
      try {
        await getFirestore()
          .collection(ITEMS)
          .doc(id)
          .update({ enabled: false, endedReason: reason, updatedAt: Date.now() });
      } catch (err) {
        // Deleted in the meantime: there is nothing left to switch off.
        if ((err as { code?: unknown }).code !== 5) {
          throw err;
        }
      }
    },
    getState: getStockState,
    updateState: updateStockState,
  };
}
