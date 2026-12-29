// Runs the compiled Cloud Functions against an in-memory Firestore and a fake
// Emkan API that follows the v1.6 guide. No network, no credentials.
//   npm test   (from functions/)
const test = require("node:test");
const assert = require("node:assert/strict");

// ---------- in-memory firebase-admin ----------
let store = new Map();
const clone = (v) =>
  v && typeof v === "object" && !(v instanceof Date)
    ? Array.isArray(v)
      ? v.map(clone)
      : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]))
    : v;
const merge = (target, src) => {
  for (const [k, v] of Object.entries(src)) {
    const nested = v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length;
    if (nested && target[k] && typeof target[k] === "object") merge(target[k], v);
    else target[k] = clone(v);
  }
  return target;
};
const doc = (path) => ({
  path,
  id: path.split("/").pop(),
  async get() {
    const data = clone(store.get(path)); // a snapshot, not a live view
    return { exists: !!data, id: this.id, ref: this, data: () => clone(data) };
  },
  async set(data, opts) {
    store.set(path, merge(opts?.merge ? store.get(path) || {} : {}, data));
  },
  async update(data) {
    const current = store.get(path);
    if (!current) throw new Error(`update of missing doc ${path}`);
    for (const [key, value] of Object.entries(data)) {
      const parts = key.split(".");
      const last = parts.pop();
      parts.reduce((o, p) => (o[p] ??= {}), current)[last] = clone(value);
    }
  },
});
const fakeDb = {
  doc,
  batch() {
    const ops = [];
    return {
      update: (ref, data) => ops.push(() => ref.update(data)),
      commit: async () => { for (const op of ops) await op(); },
    };
  },
  async runTransaction(fn) {
    const ops = [];
    const result = await fn({
      get: (ref) => {
        assert.equal(ops.length, 0, "Firestore requires all reads before writes");
        return ref.get();
      },
      set: (ref, data, opts) => ops.push(() => ref.set(data, opts)),
      update: (ref, data) => ops.push(() => ref.update(data)),
    });
    for (const op of ops) await op();
    return result;
  },
};
const firestore = Object.assign(() => fakeDb, {
  FieldValue: { serverTimestamp: () => "NOW" },
});
const adminPath = require.resolve("firebase-admin");
require.cache[adminPath] = {
  id: adminPath, filename: adminPath, loaded: true,
  exports: { initializeApp() {}, firestore, credential: {} },
};
process.env.GCLOUD_PROJECT = "demo";
delete process.env.RESEND_API_KEY;
const fns = require("../lib/index.js");

// ---------- fake Emkan ----------
const emkan = {};
const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = (body = {}) => json(200, { code: "I000000", description: "Successful Operation", ...body });
global.fetch = async (url, init = {}) => {
  const { host, pathname, searchParams } = new URL(url);
  if (!host.endsWith("gw-pub.emkanfinance.com.sa")) throw new Error(`unexpected call to ${host}`);
  const body = init.body ? JSON.parse(init.body) : undefined;
  emkan.calls.push({ host, pathname, method: init.method, headers: init.headers, body });
  assert.equal(init.headers.Authorization, `Basic ${Buffer.from("user:pass").toString("base64")}`);
  if (emkan.fail) return emkan.fail();
  if (pathname.endsWith("/merchantConfig")) {
    return ok({ orderUpperLimit: 20000, orderLowerLimit: 200, allowedInstallments: 5, merchantCode: "SAU1" });
  }
  if (pathname.endsWith("/order-create")) {
    const orderId = `code-${++emkan.created}`;
    emkan.status[orderId] = "CREATED";
    return ok({ orderId, paymentURL: `uat-bnpl.emkanfinance.com.sa/auth/${orderId}` });
  }
  if (pathname.includes("/order-status/")) {
    assert.equal(searchParams.get("merchantId"), "354");
    return ok({ statusCode: emkan.status[pathname.split("/").pop()] });
  }
  if (pathname.includes("/refund-details/")) {
    return ok({
      orderAmount: "625",
      totalCancelledAmount: String(emkan.refunded),
      remainingOrderAmount: String(625 - emkan.refunded),
    });
  }
  if (pathname.endsWith("/refund/submit")) {
    emkan.refunded += Number(body.refundAmount);
    return ok();
  }
  if (pathname.endsWith("/cancelOrder")) {
    emkan.status[body.orderCode] = "CANCELED";
    return ok();
  }
  throw new Error(`unknown path ${pathname}`);
};

// ---------- helpers ----------
const ORDER = "stores/shop/orders/o1";
const RECORD = "pending_payments/emkan_shop_o1";
const context = (uid) => ({
  auth: uid ? { uid, token: {} } : undefined,
  rawRequest: { headers: { origin: "https://shop.example" } },
});
const call = (name, data = {}, uid = "buyer") =>
  fns[name].run({ storeId: "shop", ...data }, context(uid));
const checkout = () => call("emkanCreateCheckout", { orderId: "o1" });
const order = () => store.get(ORDER);
const stock = () => store.get("stores/shop/products/p1").stock;
const createCalls = () => emkan.calls.filter((c) => c.pathname.endsWith("/order-create"));
const triggerCreated = async () =>
  fns.onOrderCreated.run(await doc(ORDER).get(), { params: { storeId: "shop", orderId: "o1" } });
const webhook = async (eventCode, { path, orderCode, method = "POST" } = {}) => {
  const target = path ?? new URL(createCalls().at(-1).body.callbackUrl).pathname.replace("/emkanWebhook", "");
  let status;
  await fns.emkanWebhook(
    { method, path: target, headers: {}, body: { orderCode: orderCode ?? `code-${emkan.created}`, eventCode, merchantId: "354", nationalId: "1" } },
    { status(s) { status = s; return this; }, json() {}, send() {}, on() {}, end() {} },
  );
  return status;
};
const setOrder = (patch = {}) =>
  store.set(ORDER, {
    userId: "buyer", customer: "عميل", email: "b@example.com", phone: "0501234567",
    items: [{ productId: "p1", name: "منتج", quantity: 2, price: 300 }],
    total: 625, status: "pending", paymentMethod: "emkan", paymentStatus: "pending", ...patch,
  });

test.beforeEach(() => {
  store = new Map([
    ["stores/shop", { active: true }],
    ["stores/shop/users/boss", { role: "admin" }],
    ["stores/shop/users/buyer", { role: "customer" }],
    ["stores/shop/products/p1", { name: "منتج", price: 300, stock: 10 }],
    ["stores/shop/settings/store", {
      shipping: { freeShippingThreshold: 1000, defaultShippingCost: 25, enableFreeShipping: true },
    }],
    ["stores/shop/settings/emkan", {
      enabled: true, environment: "uat", merchantId: "354", merchantCode: "SAU1",
      username: "user", password: "pass", minAmount: 200, maxAmount: 20000, installments: 5,
    }],
  ]);
  setOrder();
  Object.assign(emkan, { calls: [], created: 0, status: {}, refunded: 0, fail: null });
});

test("create order request follows the guide", async () => {
  await triggerCreated();
  const result = await checkout();
  assert.deepEqual(result, {
    status: "redirect",
    paymentUrl: "https://uat-bnpl.emkanfinance.com.sa/auth/code-1",
  });
  const { host, pathname, method, headers, body } = createCalls()[0];
  assert.equal(`${method} ${host}${pathname}`, "POST uat-gw-pub.emkanfinance.com.sa/retail-uat/bnpl/bff/v1/order-create");
  assert.equal(headers.MERCHANT_CODE, "SAU1");
  assert.ok(headers["origin-source-channel"] && headers["caller-reference-number"]);
  assert.equal(body.billAmount, 625);
  assert.equal(body.mobileNumber, "501234567");
  assert.equal(body.merchantId, 354);
  assert.equal(body.successRedirectionUrl, "https://shop.example/order-confirmation/o1?emkan=success");
  assert.match(body.callbackUrl, /^https:\/\/us-central1-demo\.cloudfunctions\.net\/emkanWebhook\/shop\/o1\/[0-9a-f-]{36}$/);
  assert.equal(stock(), 8);
});

test("webhook marks paid only when Emkan's status API says COMPLETED", async () => {
  await triggerCreated();
  await checkout();
  assert.equal(await webhook("DOWN_PAYMENT_SUCCESS"), 503);
  assert.equal(order().paymentStatus, "pending");
  emkan.status["code-1"] = "COMPLETED";
  assert.equal(await webhook("DOWN_PAYMENT_SUCCESS"), 200);
  assert.equal(await webhook("DOWN_PAYMENT_SUCCESS"), 200); // retry is idempotent
  assert.equal(order().paymentStatus, "paid");
  assert.equal(order().emkanOrderCode, "code-1");
  assert.equal(stock(), 8);
  assert.deepEqual(await checkout(), { status: "paid" });
  assert.equal(createCalls().length, 1);
});

test("webhook rejects unknown references, wrong codes and non-POST", async () => {
  await checkout();
  emkan.status["code-1"] = "COMPLETED";
  assert.equal(await webhook("DOWN_PAYMENT_SUCCESS", { path: "/shop/o1/guess" }), 404);
  assert.equal(await webhook("DOWN_PAYMENT_SUCCESS", { path: "/shop/o1/constructor" }), 404);
  assert.equal(await webhook("DOWN_PAYMENT_SUCCESS", { path: "/shop" }), 404);
  assert.equal(await webhook("DOWN_PAYMENT_SUCCESS", { orderCode: "other" }), 400);
  assert.equal(await webhook("DOWN_PAYMENT_SUCCESS", { method: "GET" }), 405);
  assert.equal(order().paymentStatus, "pending");
});

test("expiry returns stock, retry takes it again with a new Emkan order", async () => {
  await triggerCreated();
  await checkout();
  assert.equal(await webhook("EXPIRED"), 200);
  assert.equal(order().paymentStatus, "failed");
  assert.equal(stock(), 10);
  assert.equal(await webhook("EXPIRED"), 200);
  assert.equal(stock(), 10);
  assert.equal((await call("emkanGetPaymentStatus", { orderId: "o1" })).paymentStatus, "failed");

  assert.equal((await checkout()).status, "redirect");
  assert.equal(createCalls()[1].body.orderId, "o1-2");
  assert.equal(order().paymentStatus, "pending");
  assert.equal(stock(), 8);
});

test("payment landing after expiry still counts and re-takes stock", async () => {
  await triggerCreated();
  await checkout();
  await webhook("EXPIRED");
  emkan.status["code-1"] = "COMPLETED";
  assert.equal(await webhook("DOWN_PAYMENT_SUCCESS"), 200);
  assert.equal(order().paymentStatus, "paid");
  assert.equal(stock(), 8);
});

test("retry is refused when the product sold out", async () => {
  await triggerCreated();
  await checkout();
  await webhook("EXPIRED");
  store.get("stores/shop/products/p1").stock = 1;
  await assert.rejects(checkout(), /لم تعد متوفرة/);
  assert.equal(stock(), 1);
});

test("open session is reused; a missed webhook is caught by the status check", async () => {
  await checkout();
  assert.equal((await checkout()).paymentUrl, "https://uat-bnpl.emkanfinance.com.sa/auth/code-1");
  assert.equal(createCalls().length, 1);
  emkan.status["code-1"] = "COMPLETED";
  assert.deepEqual(await call("emkanGetPaymentStatus", { orderId: "o1" }), { gateway: true, paymentStatus: "paid" });
  assert.equal(order().paymentStatus, "paid");
});

test("paying two sessions flags the duplicate", async () => {
  await triggerCreated();
  await checkout();
  const first = new URL(createCalls()[0].body.callbackUrl).pathname.replace("/emkanWebhook", "");
  await webhook("EXPIRED");
  await checkout();
  emkan.status["code-1"] = emkan.status["code-2"] = "COMPLETED";
  await webhook("DOWN_PAYMENT_SUCCESS");
  assert.equal(await webhook("DOWN_PAYMENT_SUCCESS", { path: first, orderCode: "code-1" }), 200);
  assert.equal(order().emkanOrderCode, "code-2");
  assert.equal(order().emkanDuplicateOrderCode, "code-1");
  assert.equal(stock(), 8);
});

test("Emkan failure keeps the order retryable and stock consistent", async () => {
  emkan.fail = () => json(400, { code: "BNPLO-2004", description: "bad credentials" });
  await assert.rejects(checkout(), /بيانات الدخول/);
  assert.equal(order().paymentStatus, "failed");
  await triggerCreated(); // trigger arriving after the failure must not hold stock
  assert.equal(stock(), 10);
  emkan.fail = null;
  assert.equal((await checkout()).status, "redirect");
  assert.equal(stock(), 8);
});

test("checkout guards: owner, tampered total, limits, fractional quantity, sign-in", async () => {
  await assert.rejects(call("emkanCreateCheckout", { orderId: "o1" }, "stranger"), /غير موجود/);
  await assert.rejects(call("emkanCreateCheckout", { orderId: "o1" }, null), /تسجيل الدخول/);
  await assert.rejects(call("emkanGetPaymentStatus", { orderId: "o1" }, "stranger"), /الأدمن/);
  setOrder({ total: 1 });
  await assert.rejects(checkout(), /لا يطابق/);
  setOrder({ items: [{ productId: "p1", quantity: 0.5, price: 300 }], total: 175 });
  await assert.rejects(checkout(), /كمية/);
  store.get("stores/shop/settings/emkan").minAmount = 700;
  setOrder();
  await assert.rejects(checkout(), /متاح للطلبات بين 700/);
  assert.equal(createCalls().length, 0);
});

test("refund: admin only, capped, partial then full", async () => {
  await checkout();
  await assert.rejects(call("emkanRefundPayment", { orderId: "o1", amount: 10 }, "boss"), /المدفوعة فقط/);
  emkan.status["code-1"] = "COMPLETED";
  await webhook("DOWN_PAYMENT_SUCCESS");
  await assert.rejects(call("emkanRefundPayment", { orderId: "o1", amount: 10 }), /الأدمن/);
  await assert.rejects(call("emkanRefundPayment", { orderId: "o1", amount: 626 }, "boss"), /625/);
  await assert.rejects(call("emkanCancelPayment", { orderId: "o1" }, "boss"), /الاسترداد/);

  await call("emkanRefundPayment", { orderId: "o1", amount: 100 }, "boss");
  assert.equal(emkan.calls.find((c) => c.pathname.endsWith("/submit")).body.refundAmount, "100");
  assert.equal(order().refundedAmount, 100);
  assert.equal(order().paymentStatus, "paid");
  await assert.rejects(call("emkanRefundPayment", { orderId: "o1", amount: 100 }, "boss"), /قيد المعالجة/);

  emkan.refunded = 625;
  assert.equal(await webhook("FULLY_REFUND"), 200);
  assert.equal(order().paymentStatus, "refunded");
});

test("admin cancel closes the session and returns stock", async () => {
  await triggerCreated();
  await checkout();
  await call("emkanCancelPayment", { orderId: "o1" }, "boss");
  assert.equal(order().paymentStatus, "failed");
  assert.equal(stock(), 10);
  assert.equal(await webhook("CANCELED"), 200);
  assert.equal(stock(), 10);
});

test("settings: verified before enabling, password never returned, UAT password not reused", async () => {
  const input = { enabled: true, environment: "uat", merchantId: "354", username: "user", password: "" };
  store.get("stores/shop/settings/emkan").merchantCode = "";
  const saved = await call("emkanSaveSettings", input, "boss");
  assert.equal(saved.verified, true);
  assert.equal(store.get("stores/shop/settings/emkan").password, "pass");
  assert.equal(store.get("stores/shop/settings/emkan").merchantCode, "SAU1"); // from Emkan
  const read = await call("emkanGetSettings", {}, "boss");
  assert.equal(read.hasPassword, true);
  assert.ok(!("password" in read));

  await assert.rejects(call("emkanSaveSettings", { ...input, environment: "production" }, "boss"), /مطلوبة/);
  const live = await call("emkanSaveSettings", { ...input, environment: "production", password: "pass" }, "boss");
  assert.equal(live.verified, true);
  assert.equal(emkan.calls.at(-1).host + emkan.calls.at(-1).pathname, "gw-pub.emkanfinance.com.sa/retail/bnpl/partner-management/v1/354/merchantConfig");
  await assert.rejects(call("emkanSaveSettings", input), /الأدمن/);

  emkan.fail = () => json(401, {});
  assert.equal((await call("emkanSaveSettings", { ...input, password: "pass" }, "boss")).verified, false);
  assert.deepEqual(await call("emkanGetAvailability"), { enabled: false });
});

test("confirmation and fulfilment wait for payment", async () => {
  await triggerCreated();
  assert.equal(order().emailSent, undefined);
  await checkout();
  const before = await doc(ORDER).get();
  emkan.status["code-1"] = "COMPLETED";
  await webhook("DOWN_PAYMENT_SUCCESS");
  const after = await doc(ORDER).get();
  await fns.onOrderUpdated.run({ before, after }, { params: { storeId: "shop", orderId: "o1" } });
  assert.equal(order().emailSent, true);
});

test("without the gateway the manual flow is unchanged", async () => {
  store.delete("stores/shop/settings/emkan");
  await triggerCreated();
  assert.equal(stock(), 8);
  assert.equal(store.has(RECORD), false);
  assert.deepEqual(await call("emkanGetPaymentStatus", { orderId: "o1" }), { gateway: false, paymentStatus: "pending" });
});
