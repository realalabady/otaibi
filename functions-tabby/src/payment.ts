/**
 * Settles a Tabby payment. Shared by the webhook and the customer's return.
 *
 * The order is saved with its payment id in pending_payments before the customer
 * leaves for Tabby, and only becomes a document in stores/{storeId}/orders once
 * Tabby confirms the money. So an abandoned session never holds stock or shows up
 * as an order, and the project's shared onOrderCreated trigger (stock, email,
 * supplier) runs exactly once, for a paid order.
 */
import type { DocumentData, DocumentReference, Timestamp } from "firebase-admin/firestore";
import { db, loadSettings, now, storeDoc } from "./store";
import { capturePayment, getPayment, type TabbyPayment } from "./tabbyClient";

export type Outcome = "paid" | "pending" | "failed";

export interface PaymentRecord {
  storeId: string;
  orderId: string;
  userId: string;
  paymentMethod: "tabby";
  paymentId: string;
  /** Two decimals, exactly as sent to Tabby. */
  amount: string;
  currency: "SAR";
  state: "open" | "paid" | "failed";
  order: DocumentData;
  createdAt: Timestamp;
}

export const recordRef = (storeId: string, orderId: string): DocumentReference =>
  db().doc(`pending_payments/tabby_${storeId}_${orderId}`);

export async function loadRecord(
  storeId: string,
  orderId: string,
): Promise<PaymentRecord | null> {
  const snap = await recordRef(storeId, orderId).get();
  return snap.exists ? (snap.data() as PaymentRecord) : null;
}

const halalas = (amount: unknown) => Math.round(Number(amount) * 100);
const sum = (entries: { amount: string }[] = []) =>
  entries.reduce((total, entry) => total + halalas(entry.amount), 0);

async function markPaid(record: PaymentRecord, payment: TabbyPayment): Promise<void> {
  const { storeId, orderId } = record;
  const pRef = recordRef(storeId, orderId);
  const oRef = storeDoc(storeId, "orders", orderId);
  const refunded = sum(payment.refunds);
  await db().runTransaction(async (tx) => {
    const [recordSnap, orderSnap] = await Promise.all([tx.get(pRef), tx.get(oRef)]);
    const status = {
      paymentStatus: refunded >= halalas(record.amount) ? "refunded" : "paid",
      tabbyStatus: payment.status,
      ...(refunded > 0 ? { refundedAmount: refunded / 100 } : {}),
      updatedAt: now(),
    };
    if (recordSnap.data()?.state === "paid") {
      // Duplicate or later event (e.g. a refund). A deleted order stays deleted.
      if (orderSnap.exists) tx.update(oRef, status);
      return;
    }
    tx.set(oRef, {
      ...record.order,
      ...status,
      tabbyPaymentId: record.paymentId,
      createdAt: record.createdAt,
      paidAt: now(),
    });
    tx.update(pRef, { state: "paid", updatedAt: now() });
    tx.delete(storeDoc(storeId, "carts", record.userId));
  });
}

async function markFailed(record: PaymentRecord): Promise<void> {
  const ref = recordRef(record.storeId, record.orderId);
  await db().runTransaction(async (tx) => {
    // A paid order never goes back to unpaid, whatever arrives late.
    if ((await tx.get(ref)).data()?.state !== "open") return;
    tx.update(ref, { state: "failed", updatedAt: now() });
  });
}

/** Asks Tabby for the real state, captures if authorized, and applies the result. */
export async function settlePayment(record: PaymentRecord): Promise<Outcome> {
  const settings = await loadSettings(record.storeId);
  if (!settings) throw new Error(`No Tabby settings for ${record.storeId}`);

  let payment = await getPayment(settings, record.paymentId);
  const due = halalas(record.amount);
  if (
    halalas(payment.amount) !== due ||
    payment.currency !== record.currency ||
    payment.order?.reference_id !== record.orderId
  ) {
    throw new Error(
      `Tabby payment ${record.paymentId} does not match order ${record.storeId}/${record.orderId}`,
    );
  }

  if (payment.status === "AUTHORIZED" && sum(payment.captures) < due) {
    try {
      payment = await capturePayment(
        settings,
        record.paymentId,
        record.amount,
        `${record.orderId}-capture`,
      );
    } catch (error) {
      // Timed out, or the webhook and the return raced: Tabby knows which.
      payment = await getPayment(settings, record.paymentId);
      if (sum(payment.captures) < due) throw error;
    }
  }

  const captured = sum(payment.captures);
  if (captured >= due) {
    await markPaid(record, payment);
    return "paid";
  }
  switch (payment.status) {
    case "CREATED":
      return "pending";
    case "REJECTED":
    case "EXPIRED":
      await markFailed(record);
      return "failed";
    case "CLOSED":
      if (captured === 0) {
        await markFailed(record);
        return "failed";
      }
  }
  throw new Error(
    `Tabby payment ${record.paymentId} is ${payment.status} with ${captured / 100} of ${record.amount} captured`,
  );
}
