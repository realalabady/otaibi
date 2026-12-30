/**
 * Tabby backend for this storefront.
 *
 * Deployed as its own codebase ("otaibi-tabby") with prefixed names: the Firebase
 * project is shared by several stores, and another one already runs functions called
 * tabbyPrescore, tabbyCreateCheckout, tabbyWebhook... Reusing those names would
 * replace that store's live payments. Deploy with:
 *   firebase deploy --only functions:otaibi-tabby
 */
import * as admin from "firebase-admin";
import { https, logger } from "firebase-functions/v1";
import { randomBytes, timingSafeEqual } from "crypto";
import * as checkout from "./checkout";
import { loadRecord, settlePayment, type Outcome } from "./payment";
import {
  isOrderId,
  isStoreId,
  loadSettings,
  now,
  requireAuth,
  requireStoreAdmin,
  requireStoreId,
  settingsRef,
  storeDoc,
} from "./store";
import { TabbyApiError, upsertWebhook } from "./tabbyClient";

const { HttpsError } = https;

admin.initializeApp();

const WEBHOOK_HEADER = "X-Auth-Key";
const webhookUrl = (storeId: string) =>
  `https://us-central1-${process.env.GCLOUD_PROJECT}.cloudfunctions.net/otaibiTabbyWebhook/${storeId}`;

/** Expected errors keep their Arabic message; anything else is only logged. */
const callable = <T>(
  handler: (data: any, context: https.CallableContext) => Promise<T>,
) =>
  https.onCall(async (data, context) => {
    try {
      return await handler(data, context);
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      logger.error("Tabby function failed", error);
      throw new HttpsError("internal", "خطأ غير متوقع");
    }
  });

function requireCustomer(context: https.CallableContext): checkout.Customer {
  const { uid, token } = requireAuth(context);
  if (!token.email) {
    throw new HttpsError("failed-precondition", "حسابك بلا بريد إلكتروني");
  }
  return { uid, email: token.email, emailVerified: token.email_verified === true };
}

/** Back to the site the customer is on, since that is where they are signed in. */
async function returnBaseUrl(storeId: string, origin?: string): Promise<string> {
  if (origin && /^(https:\/\/[a-z0-9.-]+|http:\/\/localhost)(:\d+)?$/i.test(origin)) {
    return origin;
  }
  const saved = (await storeDoc(storeId, "settings", "store").get()).data()?.store?.baseUrl;
  if (typeof saved === "string" && /^https:\/\//.test(saved.trim())) {
    return saved.trim().replace(/\/+$/, "");
  }
  throw new HttpsError("failed-precondition", "رابط المتجر غير مضبوط");
}

// ==================== Customer ====================

export const otaibiTabbySaveCart = callable(async (data, context) => {
  const { uid } = requireAuth(context);
  await checkout.saveCart(await requireStoreId(data), uid, data.items);
  return { ok: true };
});

export const otaibiTabbyPrescore = callable(async (data, context) => {
  const customer = requireCustomer(context);
  return checkout.prescore(await requireStoreId(data), customer, data.phone);
});

export const otaibiTabbyCreateCheckout = callable(async (data, context) => {
  const customer = requireCustomer(context);
  const storeId = await requireStoreId(data);
  const base = await returnBaseUrl(storeId, context.rawRequest.headers.origin);
  return checkout.startCheckout(storeId, customer, data, base);
});

/** The return URL proves nothing, so the browser asks here what really happened. */
export const otaibiTabbyGetPaymentStatus = callable(
  async (data, context): Promise<{ status: Outcome }> => {
    const { uid } = requireAuth(context);
    const storeId = await requireStoreId(data);
    const record = isOrderId(data.orderId) ? await loadRecord(storeId, data.orderId) : null;
    if (!record || record.userId !== uid) {
      throw new HttpsError("not-found", "عملية الدفع غير موجودة");
    }
    if (record.state === "paid") return { status: "paid" };
    try {
      return { status: await settlePayment(record) };
    } catch (error) {
      // The webhook will settle it; the page keeps asking meanwhile.
      logger.error("Tabby settle on return failed", error);
      return { status: "pending" };
    }
  },
);

// ==================== Webhook ====================

function sameSecret(received: string | undefined, expected: string): boolean {
  const a = Buffer.from(received ?? "");
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** /otaibiTabbyWebhook/{storeId}. Anything but 200 makes Tabby retry (4 times). */
export const otaibiTabbyWebhook = https.onRequest(async (req, res) => {
  const answer = (status: number) => void res.status(status).json({ ok: status === 200 });
  if (req.method !== "POST") return answer(405);
  try {
    const storeId = req.path.replace(/^\/|\/$/g, "");
    const settings = isStoreId(storeId) ? await loadSettings(storeId) : null;
    if (!settings) return answer(404);
    if (!sameSecret(req.get(WEBHOOK_HEADER), settings.webhookSecret)) return answer(401);

    // The body only says which payment to look at; its status is never believed.
    const orderId = req.body?.order?.reference_id;
    const record = isOrderId(orderId) ? await loadRecord(storeId, orderId) : null;
    if (!record || record.paymentId !== req.body.id) return answer(404);
    const outcome = await settlePayment(record);
    logger.info("Tabby webhook", { storeId, orderId, event: req.body.status, outcome });
    return answer(200);
  } catch (error) {
    logger.error("Tabby webhook failed", error);
    return answer(500);
  }
});

// ==================== Admin ====================

export const otaibiTabbyGetSettings = callable(async (data, context) => {
  const { storeId } = await requireStoreAdmin(data, context);
  const saved = (await settingsRef(storeId).get()).data() ?? {};
  return {
    enabled: saved.enabled === true,
    publicKey: saved.publicKey ?? "",
    merchantCode: saved.merchantCode ?? "",
    hasSecretKey: Boolean(saved.secretKey),
  };
});

/**
 * Enabling checks the keys against Tabby and registers the webhook for them. Test and
 * live webhooks are separate, so saving the live keys registers the live one.
 */
export const otaibiTabbySaveSettings = callable(async (data, context) => {
  const { storeId, uid } = await requireStoreAdmin(data, context);
  const publicConfig = storeDoc(storeId, "settings", "store");
  const audit = { updatedAt: now(), updatedBy: uid };

  if (data.enabled !== true) {
    await Promise.all([
      settingsRef(storeId).set({ enabled: false, ...audit }, { merge: true }),
      publicConfig.set(
        { tabbyPublic: admin.firestore.FieldValue.delete() },
        { merge: true },
      ),
    ]);
    return { enabled: false, isTest: false };
  }

  const saved = (await settingsRef(storeId).get()).data() ?? {};
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const publicKey = text(data.publicKey);
  const merchantCode = text(data.merchantCode);
  // Never returned to the browser, so an empty field means "keep the saved key".
  const secretKey = text(data.secretKey) || saved.secretKey || "";

  if (!publicKey.startsWith("pk_") || !secretKey.startsWith("sk_")) {
    throw new HttpsError("invalid-argument", "المفتاح العام يبدأ بـ pk_ والسري بـ sk_");
  }
  const isTest = secretKey.startsWith("sk_test_");
  if (publicKey.startsWith("pk_test_") !== isTest) {
    throw new HttpsError("invalid-argument", "لا تخلط مفاتيح الاختبار بالمفاتيح الحية");
  }
  if (!/^[\w-]{1,64}$/.test(merchantCode)) {
    throw new HttpsError("invalid-argument", "رمز التاجر (Merchant Code) غير صالح");
  }

  const webhookSecret = saved.webhookSecret || randomBytes(32).toString("hex");
  let webhookId: string;
  try {
    webhookId = await upsertWebhook({ secretKey, merchantCode }, webhookUrl(storeId), {
      title: WEBHOOK_HEADER,
      value: webhookSecret,
    });
  } catch (error) {
    if (!(error instanceof TabbyApiError)) throw error;
    logger.error("Tabby settings check failed", { storeId, error: error.message });
    throw new HttpsError(
      "failed-precondition",
      error.httpStatus === 401 || error.httpStatus === 403
        ? "رفضت تابي المفتاح السري أو رمز التاجر. لم يُحفظ شيء."
        : "تعذّر تسجيل الـ webhook لدى تابي. لم يُحفظ شيء، حاول مرة أخرى.",
    );
  }

  await Promise.all([
    settingsRef(storeId).set({
      enabled: true,
      publicKey,
      secretKey,
      merchantCode,
      webhookSecret,
      webhookId,
      ...audit,
    }),
    publicConfig.set({ tabbyPublic: { publicKey, merchantCode } }, { merge: true }),
  ]);
  return { enabled: true, isTest };
});
