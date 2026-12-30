/** Store-scoped Firestore access and permission checks (see SHARED-DB.md). */
import * as admin from "firebase-admin";
import { https } from "firebase-functions/v1";
import type { TabbyCredentials } from "./tabbyClient";

const { HttpsError } = https;

const STORE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ORDER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const db = () => admin.firestore();
export const now = () => admin.firestore.FieldValue.serverTimestamp();

export const storeCol = (storeId: string, name: string) =>
  db().collection(`stores/${storeId}/${name}`);
export const storeDoc = (storeId: string, name: string, id: string) =>
  db().doc(`stores/${storeId}/${name}/${id}`);

export const isStoreId = (value: unknown): value is string =>
  typeof value === "string" && STORE_ID_PATTERN.test(value);
export const isOrderId = (value: unknown): value is string =>
  typeof value === "string" && ORDER_ID_PATTERN.test(value);

export async function requireStoreId(data: any): Promise<string> {
  const storeId = data?.storeId;
  if (!isStoreId(storeId)) {
    throw new HttpsError("invalid-argument", "معرف المتجر (storeId) مطلوب");
  }
  const store = await db().doc(`stores/${storeId}`).get();
  if (!store.exists || store.data()?.active === false) {
    throw new HttpsError("not-found", "المتجر غير موجود أو غير مفعّل");
  }
  return storeId;
}

export function requireAuth(context: https.CallableContext) {
  if (!context.auth) {
    throw new HttpsError("unauthenticated", "يجب تسجيل الدخول");
  }
  return context.auth;
}

export async function requireStoreAdmin(
  data: any,
  context: https.CallableContext,
): Promise<{ storeId: string; uid: string }> {
  const { uid } = requireAuth(context);
  const storeId = await requireStoreId(data);
  const user = await storeDoc(storeId, "users", uid).get();
  if (user.data()?.role !== "admin") {
    throw new HttpsError("permission-denied", "صلاحية الأدمن مطلوبة");
  }
  return { storeId, uid };
}

export interface TabbySettings extends TabbyCredentials {
  enabled: boolean;
  publicKey: string;
  webhookSecret: string;
}

export const settingsRef = (storeId: string) =>
  storeDoc(storeId, "settings", "tabby");

/** Payments already in progress must settle even after Tabby is switched off. */
export async function loadSettings(storeId: string): Promise<TabbySettings | null> {
  const data = (await settingsRef(storeId).get()).data();
  if (!data?.secretKey || !data.merchantCode || !data.webhookSecret) return null;
  return { ...(data as TabbySettings), enabled: data.enabled === true };
}

export async function requireEnabledSettings(storeId: string): Promise<TabbySettings> {
  const settings = await loadSettings(storeId);
  if (!settings?.enabled) {
    throw new HttpsError("failed-precondition", "الدفع عبر تابي غير مفعّل");
  }
  return settings;
}
