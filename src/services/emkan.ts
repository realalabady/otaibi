/**
 * Emkan BNPL Service
 * بوابة الدفع إمكان - الفرونت إند. كل الاتصال بإمكان يتم على الخادم.
 */

import { getFunctions, httpsCallable } from "firebase/functions";

import { withStore } from "../config/store";

const functions = getFunctions();

async function call<Result>(name: string, payload: object = {}): Promise<Result> {
  const callable = httpsCallable<object, Result>(functions, name);
  return (await callable(withStore(payload))).data;
}

/** رسالة الخطأ القادمة من الخادم (عربية)، أو بديل عام للأخطاء التقنية. */
export function emkanErrorMessage(error: unknown): string {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  return code && code !== "functions/internal" && message
    ? message
    : "تعذّر الاتصال ببوابة إمكان. حاول مرة أخرى.";
}

// ==================== العميل ====================

/** enabled=false: المتجر يستخدم الطريقة اليدوية (رابط عبر واتساب). */
export type EmkanAvailability =
  | { enabled: false }
  | {
      enabled: true;
      active: boolean;
      minAmount: number;
      maxAmount: number;
      installments: number;
    };

export const getEmkanAvailability = () =>
  call<EmkanAvailability>("emkanGetAvailability");

/** ينشئ جلسة دفع للطلب أو يعيد الجلسة المفتوحة إن وُجدت. */
export const createEmkanCheckout = (orderId: string) =>
  call<{ status: "redirect"; paymentUrl: string } | { status: "paid" }>(
    "emkanCreateCheckout",
    { orderId },
  );

export interface EmkanPayment {
  gateway: boolean;
  paymentStatus: "pending" | "paid" | "failed" | "refunded";
}

export const getEmkanPayment = (orderId: string) =>
  call<EmkanPayment>("emkanGetPaymentStatus", { orderId });

// ==================== الأدمن ====================

export interface EmkanSettingsInput {
  enabled: boolean;
  environment: "uat" | "production";
  merchantId: string;
  /** API Key */
  username: string;
  /** API Secret. فارغ = الإبقاء على المحفوظ */
  password: string;
}

export const getEmkanSettings = () =>
  call<Omit<EmkanSettingsInput, "password"> & { hasPassword: boolean }>(
    "emkanGetSettings",
  );

export const saveEmkanSettings = (settings: EmkanSettingsInput) =>
  call<{ success: boolean; verified: boolean; message: string }>(
    "emkanSaveSettings",
    settings,
  );

export interface EmkanRefundDetails {
  orderAmount: number;
  refundedAmount: number;
  remainingAmount: number;
}

export const getEmkanRefundDetails = (orderId: string) =>
  call<EmkanRefundDetails>("emkanGetRefundDetails", { orderId });

export const refundEmkanPayment = (orderId: string, amount: number) =>
  call<EmkanRefundDetails>("emkanRefundPayment", { orderId, amount });

export const cancelEmkanPayment = (orderId: string) =>
  call<{ success: boolean }>("emkanCancelPayment", { orderId });
