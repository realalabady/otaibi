/**
 * Tabby Payment Service
 * تابي - الفرونت إند. الخادم (functions-tabby/) وحده يحمل المفتاح السري ويحسب المبالغ.
 */

import { useEffect } from "react";
import { getFunctions, httpsCallable } from "firebase/functions";

import { withStore } from "../config/store";
import { useStore } from "../store/useStore";
import type { Address, CartItem } from "../types";

const functions = getFunctions();

async function call<Result>(name: string, payload: object = {}): Promise<Result> {
  const callable = httpsCallable<object, Result>(functions, `otaibiTabby${name}`);
  return (await callable(withStore(payload))).data;
}

// ==================== نصوص معتمدة من تابي — لا تُعدَّل ====================

export const TABBY_METHOD_NAME = "ادفع لاحقًا مع تابي";

export const TABBY_CANCELLED =
  "لقد ألغيت الدفعة. فضلاً حاول مجددًا أو اختر طريقة دفع أخرى.";

export type TabbyRejection =
  | "not_available"
  | "order_amount_too_high"
  | "order_amount_too_low";

export const TABBY_REJECTED: Record<TabbyRejection, string> = {
  not_available:
    "نأسف، تابي غير قادرة على الموافقة على هذه العملية. الرجاء استخدام طريقة دفع أخرى.",
  order_amount_too_high:
    "قيمة الطلب تفوق الحد الأقصى المسموح به حاليًا مع تابي. يُرجى تخفيض قيمة السلة أو استخدام وسيلة دفع أخرى.",
  order_amount_too_low:
    "قيمة الطلب أقل من الحد الأدنى المطلوب لاستخدام خدمة تابي. يُرجى زيادة قيمة الطلب أو استخدام وسيلة دفع أخرى.",
};

// ==================== العميل ====================

/** رسالة الخطأ القادمة من الخادم (عربية)، أو بديل عام للأخطاء التقنية. */
export function tabbyErrorMessage(error: unknown): string {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  return code && code !== "functions/internal" && message && /[\u0600-\u06FF]/.test(message)
    ? message
    : "تعذّر الاتصال بتابي. حاول مرة أخرى.";
}

const toLines = (cart: CartItem[]) =>
  cart.map(({ product, quantity, selectedVariants }) => ({
    productId: product.id,
    quantity,
    ...(selectedVariants ? { selectedVariants } : {}),
  }));

/** مفتاح يتغير كلما تغيرت محتويات السلة. */
export const cartKey = (cart: CartItem[]) => JSON.stringify(toLines(cart));

export const saveTabbyCart = (cart: CartItem[]) =>
  call<{ ok: true }>("SaveCart", { items: toLines(cart) });

/** يبقي نسخة الخادم من السلة مطابقة: الفحص المسبق لا يقرأ إلا منها. */
export function useTabbyCartSync() {
  const cart = useStore((s) => s.cart);
  const userId = useStore((s) => s.user?.id);
  const enabled = useStore((s) => s.tabbyPublic !== null);
  useEffect(() => {
    if (!userId || !enabled) return;
    const timer = setTimeout(() => {
      saveTabbyCart(cart).catch((error) =>
        console.error("Error saving cart:", error),
      );
    }, 600);
    return () => clearTimeout(timer);
  }, [cart, userId, enabled]);
}

export const checkTabbyAvailability = (phone: string) =>
  call<{ available: boolean }>("Prescore", { phone });

/** كل نداء ينشئ جلسة جديدة؛ رابط الدفع لا يُخزَّن ولا يُعاد استخدامه. */
export const createTabbyCheckout = (request: {
  address: Address;
  notes: string;
  displayedTotal: number;
}) =>
  call<
    { status: "redirect"; url: string } | { status: "rejected"; reason: TabbyRejection }
  >("CreateCheckout", request);

export type TabbyPaymentStatus = "paid" | "pending" | "failed";

export async function getTabbyPaymentStatus(
  orderId: string,
): Promise<TabbyPaymentStatus> {
  try {
    return (await call<{ status: TabbyPaymentStatus }>("GetPaymentStatus", { orderId }))
      .status;
  } catch (error) {
    console.error("Error checking Tabby payment:", error);
    // مرجع غير معروف لن يصبح مدفوعاً؛ أي خطأ آخر مؤقت.
    return (error as { code?: string })?.code === "functions/not-found"
      ? "failed"
      : "pending";
  }
}

// ==================== الأدمن ====================

export interface TabbySettingsInput {
  enabled: boolean;
  publicKey: string;
  /** فارغ = الإبقاء على المحفوظ */
  secretKey: string;
  merchantCode: string;
}

export const getTabbySettings = () =>
  call<Omit<TabbySettingsInput, "secretKey"> & { hasSecretKey: boolean }>(
    "GetSettings",
  );

export const saveTabbySettings = (settings: TabbySettingsInput) =>
  call<{ enabled: boolean; isTest: boolean }>("SaveSettings", settings);
