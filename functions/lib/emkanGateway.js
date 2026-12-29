"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.loadSettings = loadSettings;
exports.isGatewayEnabled = isGatewayEnabled;
exports.getAvailability = getAvailability;
exports.getAdminSettings = getAdminSettings;
exports.saveSettings = saveSettings;
exports.reserveStockForNewOrder = reserveStockForNewOrder;
exports.startCheckout = startCheckout;
exports.getPaymentStatus = getPaymentStatus;
exports.handleNotification = handleNotification;
exports.cancelPayment = cancelPayment;
exports.getRefundable = getRefundable;
exports.refundPayment = refundPayment;
/**
 * Emkan payment lifecycle on top of Firestore.
 *
 * Trusted state lives in pending_payments/emkan_{storeId}_{orderId}, which no
 * client can read or write. The order document only mirrors what the UI needs.
 *
 * The webhook carries no signature, so it is never believed on its own: it is
 * addressed by an unguessable per-attempt reference, and "paid" is only ever
 * set after Emkan's own Order Status API answers COMPLETED.
 */
const crypto_1 = require("crypto");
const admin = __importStar(require("firebase-admin"));
const functions = __importStar(require("firebase-functions"));
const emkan = __importStar(require("./emkanClient"));
const { HttpsError } = functions.https;
/** Long enough for Nafath + IVR + down payment (Emkan's default is 10). */
const EXPIRES_IN_MINUTES = 30;
/** Slack before we call an untouched session expired without a webhook. */
const EXPIRY_GRACE_MS = 5 * 60000;
/** A "creating" attempt older than this belongs to a crashed invocation. */
const CREATING_TTL_MS = 60000;
const REFUND_LOCK_MS = 60000;
const DEFAULT_MIN_AMOUNT = 400;
const DEFAULT_MAX_AMOUNT = 20000;
const DEFAULT_INSTALLMENTS = 5;
const db = () => admin.firestore();
const now = () => admin.firestore.FieldValue.serverTimestamp();
const orderRef = (storeId, orderId) => db().doc(`stores/${storeId}/orders/${orderId}`);
const productRef = (storeId, productId) => db().doc(`stores/${storeId}/products/${productId}`);
const settingsRef = (storeId) => db().doc(`stores/${storeId}/settings/emkan`);
const paymentRef = (storeId, orderId) => db().doc(`pending_payments/emkan_${storeId}_${orderId}`);
// ==================== Settings ====================
async function loadSettings(storeId) {
    var _a, _b, _c;
    const data = (await settingsRef(storeId).get()).data();
    if (!(data === null || data === void 0 ? void 0 : data.merchantId) || !data.username || !data.password) {
        return null;
    }
    return {
        environment: data.environment === "production" ? "production" : "uat",
        merchantId: data.merchantId,
        merchantCode: data.merchantCode || "",
        username: data.username,
        password: data.password,
        enabled: data.enabled === true,
        minAmount: (_a = data.minAmount) !== null && _a !== void 0 ? _a : DEFAULT_MIN_AMOUNT,
        maxAmount: (_b = data.maxAmount) !== null && _b !== void 0 ? _b : DEFAULT_MAX_AMOUNT,
        installments: (_c = data.installments) !== null && _c !== void 0 ? _c : DEFAULT_INSTALLMENTS,
        active: data.active !== false,
    };
}
async function requireSettings(storeId) {
    const settings = await loadSettings(storeId);
    if (!settings) {
        throw new HttpsError("failed-precondition", "إعدادات إمكان غير مكتملة");
    }
    return settings;
}
/** When false the store keeps the manual "owner sends a link" Emkan flow. */
async function isGatewayEnabled(storeId) {
    var _a;
    return ((_a = (await loadSettings(storeId))) === null || _a === void 0 ? void 0 : _a.enabled) === true;
}
async function getAvailability(storeId) {
    const settings = await loadSettings(storeId);
    if (!(settings === null || settings === void 0 ? void 0 : settings.enabled))
        return { enabled: false };
    return {
        enabled: true,
        active: settings.active,
        minAmount: settings.minAmount,
        maxAmount: settings.maxAmount,
        installments: settings.installments,
    };
}
/** Settings for the dashboard, without the password. */
async function getAdminSettings(storeId) {
    const data = (await settingsRef(storeId).get()).data() || {};
    return {
        enabled: data.enabled === true,
        environment: data.environment === "production" ? "production" : "uat",
        merchantId: data.merchantId || "",
        username: data.username || "",
        hasPassword: Boolean(data.password),
    };
}
async function saveSettings(storeId, uid, input) {
    var _a, _b, _c, _d;
    const text = (key) => typeof input[key] === "string" ? input[key].trim() : "";
    const stored = (await settingsRef(storeId).get()).data() || {};
    const environment = input.environment === "production" ? "production" : "uat";
    // UAT and production credentials differ, so a saved password is only reused
    // within the same environment.
    const password = text("password") ||
        (stored.environment === environment ? stored.password : "") ||
        "";
    const creds = {
        environment,
        merchantId: text("merchantId"),
        username: text("username"),
        password,
        merchantCode: "",
    };
    // Keep the known code if a re-save cannot reach Emkan, so orders already in
    // progress can still be cancelled or refunded.
    if (stored.environment === environment && stored.merchantId === creds.merchantId) {
        creds.merchantCode = stored.merchantCode || "";
    }
    if (!creds.merchantId || !creds.username || !password) {
        throw new HttpsError("invalid-argument", "رقم التاجر و API Key و API Secret مطلوبة");
    }
    let config = null;
    let failure = "";
    try {
        config = await emkan.getMerchantConfig(creds, (0, crypto_1.randomUUID)());
        if (config.merchantCode) {
            creds.merchantCode = config.merchantCode;
        }
        else {
            failure = "لم تُرجع إمكان رمز التاجر لهذا الحساب";
            config = null;
        }
    }
    catch (error) {
        console.error(`Emkan config check failed for ${storeId}:`, error);
        failure = emkan.describeEmkanError(error);
    }
    // Never switch customers onto a gateway that cannot answer.
    const enabled = input.enabled === true && config !== null;
    const positive = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback;
    await settingsRef(storeId).set({
        ...creds,
        enabled,
        minAmount: positive((_a = config === null || config === void 0 ? void 0 : config.minAmount) !== null && _a !== void 0 ? _a : 0, DEFAULT_MIN_AMOUNT),
        maxAmount: positive((_b = config === null || config === void 0 ? void 0 : config.maxAmount) !== null && _b !== void 0 ? _b : 0, DEFAULT_MAX_AMOUNT),
        installments: positive((_c = config === null || config === void 0 ? void 0 : config.installments) !== null && _c !== void 0 ? _c : 0, DEFAULT_INSTALLMENTS),
        active: (_d = config === null || config === void 0 ? void 0 : config.active) !== null && _d !== void 0 ? _d : true,
        updatedAt: now(),
        updatedBy: uid,
    });
    return {
        success: true,
        verified: config !== null,
        message: config
            ? `تم الحفظ والاتصال بإمكان بنجاح (الحدود: ${config.minAmount} - ${config.maxAmount} ر.س)`
            : `تم حفظ البيانات، لكن البوابة لم تُفعّل: ${failure}`,
    };
}
// ==================== Stock ====================
function quantitiesByProduct(items) {
    const result = {};
    for (const item of Array.isArray(items) ? items : []) {
        const quantity = Number(item === null || item === void 0 ? void 0 : item.quantity) || 0;
        if (!(item === null || item === void 0 ? void 0 : item.productId) || quantity <= 0)
            continue;
        result[item.productId] = (result[item.productId] || 0) + quantity;
    }
    return result;
}
/**
 * Reads products, then returns the writes that take the stock. Split in two
 * because Firestore transactions require every read before the first write.
 */
async function prepareReservation(tx, storeId, items, strict) {
    const wanted = Object.entries(quantitiesByProduct(items));
    const snaps = await Promise.all(wanted.map(([productId]) => tx.get(productRef(storeId, productId))));
    const taken = {};
    const updates = [];
    snaps.forEach((snap, i) => {
        var _a, _b, _c;
        if (!snap.exists)
            return;
        const [productId, quantity] = wanted[i];
        const stock = Math.max(0, Number((_b = (_a = snap.data()) === null || _a === void 0 ? void 0 : _a.stock) !== null && _b !== void 0 ? _b : 0));
        if (strict && stock < quantity) {
            throw new HttpsError("failed-precondition", `الكمية المطلوبة لم تعد متوفرة: ${((_c = snap.data()) === null || _c === void 0 ? void 0 : _c.name) || productId}`);
        }
        taken[productId] = Math.min(stock, quantity);
        updates.push([snap.ref, stock - taken[productId]]);
    });
    return {
        taken,
        write: () => updates.forEach(([ref, stock]) => tx.update(ref, { stock, updatedAt: now() })),
    };
}
/** Gives back what was reserved. Reads first, so call before other writes. */
async function releaseStock(tx, record) {
    if (record.stockState === "reserved") {
        const reserved = Object.entries(record.reservedStock || {});
        const snaps = await Promise.all(reserved.map(([productId]) => tx.get(productRef(record.storeId, productId))));
        snaps.forEach((snap, i) => {
            var _a, _b;
            if (!snap.exists)
                return; // product deleted meanwhile
            tx.update(snap.ref, {
                stock: Number((_b = (_a = snap.data()) === null || _a === void 0 ? void 0 : _a.stock) !== null && _b !== void 0 ? _b : 0) + reserved[i][1],
                updatedAt: now(),
            });
        });
    }
    return { stockState: "released", reservedStock: {} };
}
/** Called once from onOrderCreated for gateway orders. */
async function reserveStockForNewOrder(storeId, orderId, order) {
    const ref = paymentRef(storeId, orderId);
    await db().runTransaction(async (tx) => {
        const record = (await tx.get(ref)).data();
        // Already handled, or the payment failed before this trigger got to run.
        if (record === null || record === void 0 ? void 0 : record.stockState)
            return;
        const reservation = await prepareReservation(tx, storeId, order.items, false);
        reservation.write();
        tx.set(ref, {
            storeId,
            orderId,
            userId: order.userId,
            paymentMethod: "emkan",
            stockState: "reserved",
            reservedStock: reservation.taken,
        }, { merge: true });
    });
}
// ==================== State transitions ====================
async function markPaid(storeId, orderId, ref, emkanStatus) {
    await db().runTransaction(async (tx) => {
        var _a;
        const pRef = paymentRef(storeId, orderId);
        const oRef = orderRef(storeId, orderId);
        const [recordSnap, orderSnap] = await Promise.all([tx.get(pRef), tx.get(oRef)]);
        const record = recordSnap.data();
        if (record.paidRef === ref)
            return;
        const orderCode = record.attempts[ref].orderCode;
        if (record.paidRef) {
            // Customer completed two sessions for one order; a human must refund one.
            console.error(`Emkan duplicate payment: store=${storeId} order=${orderId} code=${orderCode}`);
            tx.set(pRef, { attempts: { [ref]: { state: "paid", emkanStatus } } }, { merge: true });
            if (orderSnap.exists) {
                tx.update(oRef, { emkanDuplicateOrderCode: orderCode, updatedAt: now() });
            }
            return;
        }
        // Paid after we had given the stock back: take it again.
        const reservation = record.stockState === "released"
            ? await prepareReservation(tx, storeId, (_a = orderSnap.data()) === null || _a === void 0 ? void 0 : _a.items, false)
            : null;
        reservation === null || reservation === void 0 ? void 0 : reservation.write();
        tx.set(pRef, {
            paidRef: ref,
            attempts: { [ref]: { state: "paid", emkanStatus } },
            ...(reservation
                ? { stockState: "reserved", reservedStock: reservation.taken }
                : {}),
            updatedAt: now(),
        }, { merge: true });
        if (orderSnap.exists) {
            tx.update(oRef, {
                paymentStatus: "paid",
                emkanGateway: true,
                emkanOrderCode: orderCode,
                emkanStatus,
                paidAt: now(),
                updatedAt: now(),
            });
        }
        else {
            console.error(`Emkan payment for a deleted order: ${storeId}/${orderId}`);
        }
    });
}
async function markUnpaid(storeId, orderId, ref, state, emkanStatus) {
    await db().runTransaction(async (tx) => {
        const pRef = paymentRef(storeId, orderId);
        const oRef = orderRef(storeId, orderId);
        const [recordSnap, orderSnap] = await Promise.all([tx.get(pRef), tx.get(oRef)]);
        const record = recordSnap.data();
        if (record.attempts[ref].state === "paid")
            return;
        const isCurrent = record.currentRef === ref && !record.paidRef;
        const stock = isCurrent ? await releaseStock(tx, record) : {};
        tx.update(pRef, {
            ...stock,
            [`attempts.${ref}.state`]: state,
            [`attempts.${ref}.emkanStatus`]: emkanStatus,
            updatedAt: now(),
        });
        if (isCurrent && orderSnap.exists) {
            tx.update(oRef, {
                paymentStatus: "failed",
                emkanStatus,
                updatedAt: now(),
            });
        }
    });
}
/** Asks Emkan for the real status of one attempt and applies it. */
async function syncAttempt(settings, record, ref, event) {
    const { storeId, orderId } = record;
    const attempt = record.attempts[ref];
    if (attempt.state === "paid")
        return "paid";
    if (!attempt.orderCode)
        return attempt.state === "creating" ? "pending" : "failed";
    if (attempt.environment !== settings.environment) {
        throw new HttpsError("failed-precondition", "أُنشئت عملية الدفع في بيئة إمكان مختلفة عن البيئة الحالية");
    }
    const status = await emkan.getOrderStatus(settings, (0, crypto_1.randomUUID)(), attempt.orderCode);
    if (status === "COMPLETED") {
        await markPaid(storeId, orderId, ref, status);
        return "paid";
    }
    if (status === "CANCELED" || status === "REJECTED_IVR") {
        await markUnpaid(storeId, orderId, ref, "failed", status);
        return "failed";
    }
    const untouched = status === "CREATED" || status === "INITIATED";
    if (status === "EXPIRED" ||
        event === "EXPIRED" ||
        (untouched && Date.now() > attempt.expiresAtMs + EXPIRY_GRACE_MS)) {
        await markUnpaid(storeId, orderId, ref, "expired", "EXPIRED");
        return "failed";
    }
    // Already closed on our side (e.g. EXPIRED webhook); only COMPLETED reopens it.
    return attempt.state === "open" ? "pending" : "failed";
}
// ==================== Checkout ====================
/** 05XXXXXXXX / 9665XXXXXXXX / +966… -> 5XXXXXXXX */
function normalizeMobile(phone) {
    const match = String(phone !== null && phone !== void 0 ? phone : "")
        .replace(/[\s-]/g, "")
        .match(/^(?:\+?966|00966|0)?(5\d{8})$/);
    if (!match)
        throw new HttpsError("invalid-argument", "رقم الجوال غير صحيح");
    return match[1];
}
async function startCheckout(opts) {
    const { storeId, uid, orderId } = opts;
    const settings = await requireSettings(storeId);
    if (!settings.enabled || !settings.active) {
        throw new HttpsError("failed-precondition", "الدفع عبر إمكان غير متاح حالياً");
    }
    const oRef = orderRef(storeId, orderId);
    const pRef = paymentRef(storeId, orderId);
    const order = (await oRef.get()).data();
    if (!order || order.userId !== uid) {
        throw new HttpsError("not-found", "الطلب غير موجود");
    }
    if (order.paymentMethod !== "emkan" || order.status === "cancelled") {
        throw new HttpsError("failed-precondition", "لا يمكن دفع هذا الطلب عبر إمكان");
    }
    // Reuse a live session rather than opening a second one the customer could
    // also pay. This also catches a payment whose webhook never arrived.
    const existing = (await pRef.get()).data();
    if (existing === null || existing === void 0 ? void 0 : existing.paidRef)
        return { status: "paid" };
    const current = (existing === null || existing === void 0 ? void 0 : existing.currentRef) ? existing.attempts[existing.currentRef] : null;
    if ((current === null || current === void 0 ? void 0 : current.state) === "open" &&
        current.paymentUrl &&
        current.environment === settings.environment) {
        let state;
        try {
            state = await syncAttempt(settings, existing, existing.currentRef);
        }
        catch (error) {
            console.error(`Emkan status check failed for ${storeId}/${orderId}:`, error);
            throw new HttpsError("unavailable", emkan.describeEmkanError(error));
        }
        if (state === "paid")
            return { status: "paid" };
        if (state === "pending") {
            return { status: "redirect", paymentUrl: current.paymentUrl };
        }
    }
    const items = Array.isArray(order.items) ? order.items : [];
    if (items.some((item) => !Number.isInteger(item === null || item === void 0 ? void 0 : item.quantity) || item.quantity < 1)) {
        throw new HttpsError("invalid-argument", "كمية غير صالحة في الطلب");
    }
    const amount = await opts.validateAmount(items, Number(order.total));
    if (amount < settings.minAmount || amount > settings.maxAmount) {
        throw new HttpsError("failed-precondition", `الدفع عبر إمكان متاح للطلبات بين ${settings.minAmount} و ${settings.maxAmount} ر.س`);
    }
    const mobileNumber = normalizeMobile(order.phone);
    const ref = (0, crypto_1.randomUUID)();
    const createdAtMs = Date.now();
    const attemptNumber = await db().runTransaction(async (tx) => {
        const record = (await tx.get(pRef)).data();
        const latest = (record === null || record === void 0 ? void 0 : record.currentRef) ? record.attempts[record.currentRef] : null;
        if ((record === null || record === void 0 ? void 0 : record.paidRef) ||
            ((latest === null || latest === void 0 ? void 0 : latest.state) === "open" && record.currentRef !== (existing === null || existing === void 0 ? void 0 : existing.currentRef)) ||
            ((latest === null || latest === void 0 ? void 0 : latest.state) === "creating" && createdAtMs - latest.createdAtMs < CREATING_TTL_MS)) {
            throw new HttpsError("aborted", "جارٍ تجهيز الدفع بالفعل، حاول بعد لحظات");
        }
        // A failed attempt returned the stock; a retry must win it back first.
        const reservation = (record === null || record === void 0 ? void 0 : record.stockState) === "released"
            ? await prepareReservation(tx, storeId, items, true)
            : null;
        reservation === null || reservation === void 0 ? void 0 : reservation.write();
        const attempt = {
            state: "creating",
            environment: settings.environment,
            createdAtMs,
            expiresAtMs: createdAtMs + EXPIRES_IN_MINUTES * 60000,
        };
        tx.set(pRef, {
            storeId,
            orderId,
            userId: uid,
            paymentMethod: "emkan",
            amount,
            currentRef: ref,
            attempts: { [ref]: attempt },
            ...(reservation
                ? { stockState: "reserved", reservedStock: reservation.taken }
                : {}),
            updatedAt: now(),
        }, { merge: true });
        tx.update(oRef, {
            paymentStatus: "pending",
            emkanGateway: true,
            updatedAt: now(),
        });
        return Object.keys((record === null || record === void 0 ? void 0 : record.attempts) || {}).length + 1;
    });
    const returnUrl = `${opts.returnBaseUrl}/order-confirmation/${orderId}`;
    let created;
    try {
        created = await emkan.createOrder(settings, ref, {
            orderId: attemptNumber === 1 ? orderId : `${orderId}-${attemptNumber}`,
            billAmount: amount,
            mobileNumber,
            successRedirectionUrl: `${returnUrl}?emkan=success`,
            failureRedirectionUrl: `${returnUrl}?emkan=failure`,
            callbackUrl: `${opts.webhookBaseUrl}/${storeId}/${orderId}/${ref}`,
            expiresInMinutes: EXPIRES_IN_MINUTES,
            items: items.map((item) => ({
                name: String(item.name || "منتج").slice(0, 200),
                price: Number(item.price) || 0,
                quantity: item.quantity,
            })),
        });
    }
    catch (error) {
        console.error(`Emkan create order failed for ${storeId}/${orderId}:`, error);
        await markUnpaid(storeId, orderId, ref, "failed", "CREATE_FAILED");
        throw new HttpsError("unavailable", emkan.describeEmkanError(error));
    }
    const batch = db().batch();
    batch.update(pRef, {
        [`attempts.${ref}.state`]: "open",
        [`attempts.${ref}.orderCode`]: created.orderCode,
        [`attempts.${ref}.paymentUrl`]: created.paymentUrl,
        updatedAt: now(),
    });
    batch.update(oRef, {
        emkanOrderCode: created.orderCode,
        emkanStatus: "CREATED",
        updatedAt: now(),
    });
    await batch.commit();
    return { status: "redirect", paymentUrl: created.paymentUrl };
}
/** Current payment state, refreshed from Emkan while it is still undecided. */
async function getPaymentStatus(storeId, orderId) {
    const order = (await orderRef(storeId, orderId).get()).data() || {};
    const stored = (order.paymentStatus || "pending");
    const settings = await loadSettings(storeId);
    const record = (await paymentRef(storeId, orderId).get()).data();
    if (!(record === null || record === void 0 ? void 0 : record.currentRef)) {
        return { gateway: (settings === null || settings === void 0 ? void 0 : settings.enabled) === true, paymentStatus: stored };
    }
    if (record.paidRef || !settings)
        return { gateway: true, paymentStatus: stored };
    try {
        return {
            gateway: true,
            paymentStatus: await syncAttempt(settings, record, record.currentRef),
        };
    }
    catch (error) {
        // The webhook remains the primary channel; show the last known state.
        console.error(`Emkan status refresh failed for ${storeId}/${orderId}:`, error);
        return { gateway: true, paymentStatus: stored };
    }
}
// ==================== 5.3.7 Merchant notifier (webhook) ====================
/** Returns the HTTP status to answer. Anything but 200 makes Emkan retry. */
async function handleNotification(path, body) {
    var _a;
    const [storeId, orderId, ref, ...rest] = path.split("/").filter(Boolean);
    const payload = (body && typeof body === "object" ? body : {});
    if (!storeId || !orderId || !ref || rest.length > 0)
        return 404;
    const record = (await paymentRef(storeId, orderId).get()).data();
    const attempt = (record === null || record === void 0 ? void 0 : record.attempts) && Object.prototype.hasOwnProperty.call(record.attempts, ref)
        ? record.attempts[ref]
        : undefined;
    if (!record || !attempt)
        return 404;
    // Notified before the create-order response was stored: ask for a retry.
    if (!attempt.orderCode)
        return 503;
    if (payload.orderCode !== attempt.orderCode)
        return 400;
    const event = String((_a = payload.eventCode) !== null && _a !== void 0 ? _a : "").toUpperCase();
    const settings = await requireSettings(storeId);
    const state = await syncAttempt(settings, record, ref, event);
    switch (event) {
        case "DOWN_PAYMENT_SUCCESS":
            return state === "paid" ? 200 : 503;
        case "FULLY_REFUND":
        case "PARTIAL_REFUND":
            if (state !== "paid")
                return 503;
            await syncRefund(settings, storeId, orderId, attempt.orderCode);
            return 200;
        case "CANCELED":
            return state === "pending" ? 503 : 200;
        default:
            return 200;
    }
}
// ==================== Admin: cancel & refund ====================
async function requireRecord(storeId, orderId) {
    const record = (await paymentRef(storeId, orderId).get()).data();
    if (!(record === null || record === void 0 ? void 0 : record.currentRef)) {
        throw new HttpsError("failed-precondition", "لا توجد عملية إمكان لهذا الطلب");
    }
    return record;
}
async function cancelPayment(storeId, orderId) {
    const settings = await requireSettings(storeId);
    const record = await requireRecord(storeId, orderId);
    const ref = record.currentRef;
    const orderCode = record.attempts[ref].orderCode;
    // Emkan requires checking the status before cancelling.
    const state = record.paidRef ? "paid" : await syncAttempt(settings, record, ref);
    if (state === "paid") {
        throw new HttpsError("failed-precondition", "الطلب مدفوع ولا يمكن إلغاؤه، استخدم الاسترداد");
    }
    if (state === "failed" || !orderCode)
        return;
    await emkan.cancelOrder(settings, (0, crypto_1.randomUUID)(), orderCode);
    await markUnpaid(storeId, orderId, ref, "failed", "CANCELED");
}
async function syncRefund(settings, storeId, orderId, orderCode) {
    var _a;
    const details = await emkan.getRefundDetails(settings, (0, crypto_1.randomUUID)(), orderCode);
    const oRef = orderRef(storeId, orderId);
    const order = await oRef.get();
    // A duplicate session's refund must not mark the real payment as refunded.
    if (order.exists && ((_a = order.data()) === null || _a === void 0 ? void 0 : _a.emkanOrderCode) === orderCode) {
        await oRef.update({
            refundedAmount: details.refundedAmount,
            ...(details.refundedAmount > 0 && details.remainingAmount <= 0
                ? { paymentStatus: "refunded" }
                : {}),
            updatedAt: now(),
        });
    }
    return details;
}
function requirePaidOrderCode(record) {
    const orderCode = record.paidRef && record.attempts[record.paidRef].orderCode;
    if (!orderCode) {
        throw new HttpsError("failed-precondition", "الاسترداد متاح للطلبات المدفوعة فقط");
    }
    return orderCode;
}
async function getRefundable(storeId, orderId) {
    const settings = await requireSettings(storeId);
    const orderCode = requirePaidOrderCode(await requireRecord(storeId, orderId));
    return syncRefund(settings, storeId, orderId, orderCode);
}
async function refundPayment(storeId, orderId, rawAmount) {
    const amount = Math.round(Number(rawAmount) * 100) / 100;
    if (!(amount > 0)) {
        throw new HttpsError("invalid-argument", "مبلغ الاسترداد غير صحيح");
    }
    const settings = await requireSettings(storeId);
    const orderCode = requirePaidOrderCode(await requireRecord(storeId, orderId));
    const details = await emkan.getRefundDetails(settings, (0, crypto_1.randomUUID)(), orderCode);
    if (amount > details.remainingAmount) {
        throw new HttpsError("failed-precondition", `المبلغ المتاح للاسترداد هو ${details.remainingAmount} ر.س`);
    }
    // Kept after success and failure alike: a timed-out request may still have
    // gone through, so a second click must wait and see the updated balance.
    const pRef = paymentRef(storeId, orderId);
    await db().runTransaction(async (tx) => {
        var _a;
        const record = (await tx.get(pRef)).data();
        if (((_a = record.refundLockUntilMs) !== null && _a !== void 0 ? _a : 0) > Date.now()) {
            throw new HttpsError("aborted", "يوجد طلب استرداد قيد المعالجة، انتظر دقيقة");
        }
        tx.update(pRef, { refundLockUntilMs: Date.now() + REFUND_LOCK_MS });
    });
    await emkan.submitRefund(settings, (0, crypto_1.randomUUID)(), orderCode, amount);
    try {
        return await syncRefund(settings, storeId, orderId, orderCode);
    }
    catch (error) {
        // The refund was accepted; the webhook will bring the final numbers.
        console.error(`Emkan refund follow-up failed for ${storeId}/${orderId}:`, error);
        return {
            ...details,
            refundedAmount: details.refundedAmount + amount,
            remainingAmount: details.remainingAmount - amount,
        };
    }
}
//# sourceMappingURL=emkanGateway.js.map