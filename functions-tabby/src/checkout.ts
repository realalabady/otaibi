/** Server-side cart, background pre-scoring, and payment sessions. */
import * as admin from "firebase-admin";
import type { DocumentData } from "firebase-admin/firestore";
import { https, logger } from "firebase-functions/v1";
import { recordRef, type PaymentRecord } from "./payment";
import { db, now, requireEnabledSettings, storeCol, storeDoc } from "./store";
import { createSession, TabbyApiError, type TabbySession } from "./tabbyClient";

const { HttpsError } = https;

const WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_CALLS = 20;
const MAX_PHONES = 3;
const MAX_CART_LINES = 100;
const MAX_QUANTITY = 999;
/** Tabby requires a high-level category; this store's products don't carry one. */
const DEFAULT_CATEGORY = "ذبائح ومواشي";
/** Same defaults as the storefront when shipping was never configured. */
const DEFAULT_SHIPPING = {
  freeShippingThreshold: 200,
  defaultShippingCost: 25,
  enableFreeShipping: true,
};

export interface Customer {
  uid: string;
  /** From the signed-in account, never from the request. */
  email: string;
  emailVerified: boolean;
}

// ==================== Cart ====================

interface CartLine {
  productId: string;
  quantity: number;
  selectedVariants?: Record<string, string>;
}

const cartRef = (storeId: string, uid: string) => storeDoc(storeId, "carts", uid);

function parseVariants(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const entries = Object.entries(raw)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .slice(0, 10)
    .map(([key, value]) => [key.slice(0, 60), value.slice(0, 120)]);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export async function saveCart(storeId: string, uid: string, raw: unknown): Promise<void> {
  if (!Array.isArray(raw) || raw.length > MAX_CART_LINES) {
    throw new HttpsError("invalid-argument", "سلة غير صالحة");
  }
  const items = raw.map((line): CartLine => {
    const { productId, quantity } = line ?? {};
    if (
      typeof productId !== "string" ||
      !/^[^/]{1,200}$/.test(productId) ||
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > MAX_QUANTITY
    ) {
      throw new HttpsError("invalid-argument", "عنصر سلة غير صالح");
    }
    const selectedVariants = parseVariants(line.selectedVariants);
    return { productId, quantity, ...(selectedVariants ? { selectedVariants } : {}) };
  });
  const ref = cartRef(storeId, uid);
  await (items.length ? ref.set({ items, updatedAt: now() }) : ref.delete());
}

interface PricedCart {
  items: (CartLine & { name: string; price: number; image: string; category: string })[];
  subtotal: number;
  shippingCost: number;
  total: number;
  /** Name of the first product without enough stock. */
  outOfStock?: string;
}

const round = (value: number) => Math.round(value * 100) / 100;
const money = (value: number) => round(value).toFixed(2);

/** Prices the customer's saved cart from the store's own products and settings. */
async function priceCart(storeId: string, uid: string): Promise<PricedCart> {
  const lines: CartLine[] = (await cartRef(storeId, uid).get()).data()?.items ?? [];
  if (lines.length === 0) throw new HttpsError("failed-precondition", "السلة فارغة");

  const [settings, ...products] = await Promise.all([
    storeDoc(storeId, "settings", "store").get(),
    ...lines.map((line) => storeDoc(storeId, "products", line.productId).get()),
  ]);
  const wanted = new Map<string, number>();
  let outOfStock: string | undefined;
  const items = lines.map((line, i) => {
    const product = products[i].data();
    const price = Number(product?.price);
    if (!product || !(price > 0)) {
      throw new HttpsError("failed-precondition", "أحد منتجات السلة لم يعد متوفراً");
    }
    const quantity = (wanted.get(line.productId) ?? 0) + line.quantity;
    wanted.set(line.productId, quantity);
    if (Number(product.stock ?? 0) < quantity) outOfStock ??= String(product.name);
    return {
      ...line,
      name: String(product.name || "منتج"),
      price,
      image: String(product.images?.[0] ?? ""),
      category: String(product.category || DEFAULT_CATEGORY),
    };
  });

  const subtotal = round(items.reduce((sum, i) => sum + i.price * i.quantity, 0));
  const shipping = settings.data()?.shipping ?? DEFAULT_SHIPPING;
  const free =
    shipping.enableFreeShipping && subtotal >= Number(shipping.freeShippingThreshold ?? 0);
  const shippingCost = free ? 0 : Number(shipping.defaultShippingCost ?? 0);
  return { items, subtotal, shippingCost, total: round(subtotal + shippingCost), outOfStock };
}

// ==================== Guards ====================

/** 05XXXXXXXX / 9665XXXXXXXX / +9665XXXXXXXX -> +9665XXXXXXXX */
function requirePhone(raw: unknown): string {
  const match = String(raw ?? "")
    .replace(/[\s-]/g, "")
    .match(/^(?:\+?966|00966|0)(5\d{8})$/);
  if (!match) throw new HttpsError("invalid-argument", "رقم الجوال غير صحيح");
  return `+966${match[1]}`;
}

/** Stops anyone from probing which phone numbers Tabby accepts. */
async function consumeQuota(
  storeId: string,
  uid: string,
  kind: "prescore" | "checkout",
  phone: string,
): Promise<void> {
  const ref = db().doc(`rate_limits/otaibiTabby_${storeId}_${uid}`);
  await db().runTransaction(async (tx) => {
    const saved = (await tx.get(ref)).data();
    const fresh = !saved || Date.now() - saved.windowStart > WINDOW_MS;
    const quota = fresh
      ? { windowStart: Date.now(), prescore: 0, checkout: 0, phones: [] as string[] }
      : (saved as { windowStart: number; prescore: number; checkout: number; phones: string[] });
    const phones = [...new Set([...quota.phones, phone])];
    if (quota[kind] >= MAX_CALLS || phones.length > MAX_PHONES) {
      throw new HttpsError(
        "resource-exhausted",
        "تجاوزت عدد المحاولات المسموح اليوم. اختر طريقة دفع أخرى.",
      );
    }
    tx.set(ref, { ...quota, phones, [kind]: quota[kind] + 1 });
  });
}

// ==================== Pre-scoring ====================

/** Answers "available or not" only; the reason never reaches the browser. */
export async function prescore(
  storeId: string,
  customer: Customer,
  rawPhone: unknown,
): Promise<{ available: boolean }> {
  const phone = requirePhone(rawPhone);
  const settings = await requireEnabledSettings(storeId);
  const { total } = await priceCart(storeId, customer.uid);
  await consumeQuota(storeId, customer.uid, "prescore", phone);
  try {
    const session = await createSession(settings, {
      payment: {
        amount: money(total),
        currency: "SAR",
        buyer: { email: customer.email, phone },
      },
      lang: "ar",
    });
    return { available: session.status !== "rejected" };
  } catch (error) {
    // Tabby's rule: on an API error or timeout keep showing the method.
    logger.warn("Tabby pre-scoring unavailable", { storeId, error: String(error) });
    return { available: true };
  }
}

// ==================== Payment session ====================

type HistoryStatus = "new" | "processing" | "complete" | "refunded" | "canceled";

export function historyStatus(order: DocumentData): HistoryStatus {
  if (order.paymentStatus === "refunded") return "refunded";
  if (order.status === "cancelled") return "canceled";
  if (order.status === "delivered") return "complete";
  if (order.paymentStatus === "paid" || ["processing", "shipped"].includes(order.status)) {
    return "processing";
  }
  return "new";
}

async function buyerRecord(storeId: string, customer: Customer) {
  const [account, orders] = await Promise.all([
    // The profile's createdAt is rewritten on profile edits; Auth keeps the real date.
    admin.auth().getUser(customer.uid),
    storeCol(storeId, "orders").where("userId", "==", customer.uid).get(),
  ]);
  const history = orders.docs
    .map((doc) => doc.data())
    .filter((order) => order.createdAt?.toDate && Number(order.total) > 0)
    .map((order) => ({
      purchased_at: order.createdAt.toDate().toISOString() as string,
      amount: money(Number(order.total)),
      status: historyStatus(order),
    }))
    .sort((a, b) => b.purchased_at.localeCompare(a.purchased_at));
  return {
    buyer_history: {
      registered_since: new Date(account.metadata.creationTime).toISOString(),
      loyalty_level: history.filter((order) => order.status === "complete").length,
      is_email_verified: customer.emailVerified,
    },
    order_history: history.slice(0, 10),
  };
}

const ADDRESS_FIELDS = [
  "fullName",
  "phone",
  "city",
  "district",
  "street",
  "building",
  "nationalAddress",
] as const;
type Address = Record<(typeof ADDRESS_FIELDS)[number], string>;

function parseAddress(raw: any): Address {
  const address = Object.fromEntries(
    ADDRESS_FIELDS.map((key) => [
      key,
      typeof raw?.[key] === "string" ? raw[key].trim().slice(0, 200) : "",
    ]),
  ) as Address;
  const required = ["fullName", "city", "district", "street", "nationalAddress"] as const;
  if (required.some((key) => !address[key])) {
    throw new HttpsError("invalid-argument", "بيانات العنوان غير مكتملة");
  }
  return address;
}

export type CheckoutResult =
  | { status: "redirect"; url: string }
  | { status: "rejected"; reason: "order_amount_too_high" | "order_amount_too_low" | "not_available" };

/** One call = one new Tabby session. Payment links are never stored or reused. */
export async function startCheckout(
  storeId: string,
  customer: Customer,
  data: any,
  returnBaseUrl: string,
): Promise<CheckoutResult> {
  const address = parseAddress(data?.address);
  const phone = requirePhone(address.phone);
  const settings = await requireEnabledSettings(storeId);
  const cart = await priceCart(storeId, customer.uid);
  if (cart.outOfStock) {
    throw new HttpsError(
      "failed-precondition",
      `الكمية المطلوبة غير متوفرة: ${cart.outOfStock}`,
    );
  }
  // The browser's total is never charged, only compared with what we charge.
  if (Math.abs(cart.total - Number(data?.displayedTotal)) > 0.01) {
    throw new HttpsError(
      "failed-precondition",
      "تغيّر سعر أحد المنتجات. احذفه من السلة وأضفه من جديد ثم أعد المحاولة.",
    );
  }
  await consumeQuota(storeId, customer.uid, "checkout", phone);

  const orderId = storeCol(storeId, "orders").doc().id;
  const amount = money(cart.total);
  const addressLine = [address.district, address.street, address.building]
    .filter(Boolean)
    .join("، ");
  const returnUrl = (result: string) =>
    `${returnBaseUrl}/checkout?tabby=${result}&order_ref=${orderId}`;

  let session: TabbySession;
  try {
    session = await createSession(settings, {
      payment: {
        amount,
        currency: "SAR",
        description: `Order ${orderId}`,
        buyer: { name: address.fullName, email: customer.email, phone },
        shipping_address: {
          city: address.city,
          address: addressLine,
          zip: address.nationalAddress,
        },
        order: {
          reference_id: orderId,
          items: cart.items.map((item) => ({
            title: item.selectedVariants
              ? `${item.name} (${Object.values(item.selectedVariants).join("، ")})`
              : item.name,
            quantity: item.quantity,
            unit_price: money(item.price),
            reference_id: item.productId,
            category: item.category,
            ...(/^https?:\/\//.test(item.image) ? { image_url: item.image } : {}),
          })),
          shipping_amount: money(cart.shippingCost),
        },
        ...(await buyerRecord(storeId, customer)),
      },
      lang: "ar",
      merchant_urls: {
        success: returnUrl("success"),
        cancel: returnUrl("cancel"),
        failure: returnUrl("failure"),
      },
    });
  } catch (error) {
    if (!(error instanceof TabbyApiError)) throw error;
    logger.error("Tabby session failed", { storeId, orderId, error: error.message });
    throw new HttpsError("unavailable", "تعذّر الاتصال بتابي. حاول مرة أخرى.");
  }

  const url = session.configuration?.available_products?.installments?.[0]?.web_url;
  const paymentId = session.payment?.id;
  if (session.status !== "created" || !url || !paymentId) {
    const reason = session.configuration?.products?.installments?.rejection_reason;
    return {
      status: "rejected",
      reason:
        reason === "order_amount_too_high" || reason === "order_amount_too_low"
          ? reason
          : "not_available",
    };
  }

  // Saved before the redirect: the webhook can arrive before the customer returns.
  const record: Omit<PaymentRecord, "createdAt"> = {
    storeId,
    orderId,
    userId: customer.uid,
    paymentMethod: "tabby",
    paymentId,
    amount,
    currency: "SAR",
    state: "open",
    order: {
      userId: customer.uid,
      customer: address.fullName,
      email: customer.email,
      phone: address.phone,
      items: cart.items.map(({ category: _category, ...item }) => item),
      total: cart.total,
      subtotal: cart.subtotal,
      shippingCost: cart.shippingCost,
      status: "pending",
      paymentMethod: "tabby",
      shippingAddress: `${address.city}، ${addressLine}، العنوان الوطني: ${address.nationalAddress}`,
      address,
      notes: typeof data?.notes === "string" ? data.notes.slice(0, 1000) : "",
    },
  };
  await recordRef(storeId, orderId).set({ ...record, createdAt: now() });
  return { status: "redirect", url };
}
