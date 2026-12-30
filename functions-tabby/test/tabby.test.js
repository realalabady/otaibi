// Runs the compiled functions against an in-memory Firestore and a fake Tabby API.
// No network, no credentials.   npm test   (from functions-tabby/)
const test = require("node:test");
const assert = require("node:assert/strict");

// ---------- in-memory firebase-admin ----------
const DELETE = Symbol("delete");
const NOW = { toDate: () => new Date("2026-12-01T00:00:00Z") };
let store = new Map();
let autoId = 0;
const snapshot = (ref) => {
  const data = store.get(ref.path);
  return { exists: !!data, id: ref.path.split("/").pop(), ref, data: () => data && { ...data } };
};
const merge = (target, source) => {
  const result = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (value === DELETE) delete result[key];
    else result[key] = value;
  }
  return result;
};
const assertStorable = (value, path = "") => {
  assert.notEqual(value, undefined, `Firestore rejects undefined at ${path}`);
  if (value && typeof value === "object" && value !== NOW) {
    for (const [k, v] of Object.entries(value)) assertStorable(v, `${path}.${k}`);
  }
};
const doc = (path) => ({
  path,
  id: path.split("/").pop(),
  async get() { return snapshot(this); },
  async set(data, options) {
    assertStorable(data, path);
    store.set(path, merge(options?.merge ? store.get(path) : {}, data));
  },
  async update(data) {
    assert.ok(store.has(path), `update of missing doc ${path}`);
    store.set(path, merge(store.get(path), data));
  },
  async delete() { store.delete(path); },
});
const fakeDb = {
  doc,
  collection: (path) => ({
    doc: () => doc(`${path}/auto${++autoId}`),
    where: (field, _op, value) => ({
      get: async () => ({
        docs: [...store.keys()]
          .filter((k) => k.startsWith(`${path}/`) && store.get(k)[field] === value)
          .map((k) => snapshot(doc(k))),
      }),
    }),
  }),
  async runTransaction(fn) {
    const writes = [];
    const write = (method) => (ref, ...args) => writes.push(() => ref[method](...args));
    const result = await fn({
      get: (ref) => {
        assert.equal(writes.length, 0, "Firestore requires all reads before writes");
        return ref.get();
      },
      set: write("set"), update: write("update"), delete: write("delete"),
    });
    for (const run of writes) await run();
    return result;
  },
};
const adminPath = require.resolve("firebase-admin");
require.cache[adminPath] = {
  id: adminPath, filename: adminPath, loaded: true,
  exports: {
    initializeApp() {},
    firestore: Object.assign(() => fakeDb, {
      FieldValue: { serverTimestamp: () => NOW, delete: () => DELETE },
    }),
    auth: () => ({
      getUser: async () => ({ metadata: { creationTime: "Wed, 14 Jan 2026 10:22:31 GMT" } }),
    }),
  },
};
process.env.GCLOUD_PROJECT = "demo";
const fns = require("../lib/index.js");

// ---------- fake Tabby ----------
let tabby;
const json = (status, body) => new Response(JSON.stringify(body), { status });
global.fetch = async (url, init) => {
  const { origin, pathname } = new URL(url);
  assert.equal(origin, "https://api.tabby.sa");
  const body = init.body && JSON.parse(init.body);
  tabby.calls.push({ method: init.method, pathname, headers: init.headers, body });
  const failure = tabby.fail?.(init.method, pathname);
  if (failure) return failure;
  if (pathname === "/api/v2/checkout") {
    if (tabby.reject) {
      return json(200, {
        status: "rejected",
        configuration: { available_products: {}, products: { installments: { rejection_reason: tabby.reject } } },
      });
    }
    const id = `pay-${tabby.calls.length}`;
    tabby.payments[id] = {
      id, status: "CREATED", amount: body.payment.amount, currency: "SAR",
      order: { reference_id: body.payment.order?.reference_id }, captures: [], refunds: [],
    };
    return json(200, {
      status: "created", payment: { id },
      configuration: { available_products: { installments: [{ web_url: `https://checkout.tabby.ai/${id}` }] } },
    });
  }
  if (pathname === "/api/v1/webhooks") {
    if (init.method === "GET") return json(200, tabby.webhooks);
    tabby.webhooks.push({ id: "wh1", ...body });
    return json(200, tabby.webhooks[0]);
  }
  if (pathname.startsWith("/api/v1/webhooks/")) return json(200, { id: "wh1", ...body });
  const [, id, capture] = pathname.match(/^\/api\/v2\/payments\/([^/]+)(\/captures)?$/);
  const payment = tabby.payments[id];
  if (capture && !payment.captures.some((c) => c.reference_id === body.reference_id)) {
    if (payment.status !== "AUTHORIZED") return json(400, { error: "not authorized" });
    payment.captures.push(body);
    payment.status = "CLOSED";
  }
  return json(200, payment);
};

// ---------- helpers ----------
const ADDRESS = {
  fullName: "عميل", phone: "0500000001", city: "الرياض", district: "النخيل",
  street: "الأمير سعود", building: "", nationalAddress: "RRRD2929",
};
const call = (name, data = {}, uid = "buyer") =>
  fns[`otaibiTabby${name}`].run(
    { storeId: "shop", ...data },
    {
      auth: uid ? { uid, token: { email: `${uid}@example.com`, email_verified: true } } : undefined,
      rawRequest: { headers: { origin: "https://shop.example" } },
    },
  );
const saveCart = (quantity = 2) =>
  call("SaveCart", { items: quantity ? [{ productId: "p1", quantity }] : [] });
const prescore = (extra) => call("Prescore", { phone: "0500000001", ...extra });
const checkout = (extra) =>
  call("CreateCheckout", { address: ADDRESS, displayedTotal: 625, ...extra });
const sessions = () => tabby.calls.filter((c) => c.pathname === "/api/v2/checkout").map((c) => c.body);
const captures = () => tabby.calls.filter((c) => c.pathname.endsWith("/captures"));
const start = async () => {
  await saveCart();
  const { url } = await checkout();
  const paymentId = url.split("/").pop();
  const orderId = sessions().at(-1).payment.order.reference_id;
  return { paymentId, orderId, payment: tabby.payments[paymentId] };
};
const order = (id) => store.get(`stores/shop/orders/${id}`);
const status = (orderId, uid) => call("GetPaymentStatus", { orderId }, uid).then((r) => r.status);
const webhook = async ({ paymentId, orderId }, { event = "authorized", secret = "hook", path = "/shop", method = "POST" } = {}) => {
  let code;
  await fns.otaibiTabbyWebhook(
    {
      method, path, headers: {},
      get: (name) => (name === "X-Auth-Key" ? secret : undefined),
      body: { id: paymentId, status: event, order: { reference_id: orderId } },
    },
    { status(s) { code = s; return this; }, json() {}, on() {}, end() {} },
  );
  return code;
};

test.beforeEach(() => {
  store = new Map([
    ["stores/shop", { active: true }],
    ["stores/shop/users/boss", { role: "admin" }],
    ["stores/shop/users/buyer", { role: "customer" }],
    ["stores/shop/products/p1", { name: "منتج", price: 300, stock: 10, images: ["https://img.example/1.jpg"] }],
    ["stores/shop/settings/store", {
      store: { storeName: "x" },
      shipping: { freeShippingThreshold: 1000, defaultShippingCost: 25, enableFreeShipping: true },
    }],
    ["stores/shop/settings/tabby", {
      enabled: true, publicKey: "pk_test_1", secretKey: "sk_test_1", merchantCode: "MC", webhookSecret: "hook",
    }],
  ]);
  tabby = { calls: [], payments: {}, webhooks: [], reject: null, fail: null };
});

test("pre-scoring: saved cart and server amount only, minimal answer", async () => {
  await assert.rejects(prescore(), /السلة فارغة/);
  assert.equal(tabby.calls.length, 0);
  await saveCart();
  const forged = { amount: "1.00", items: [{ productId: "p1", quantity: 1 }], email: "x@evil.com" };
  assert.deepEqual(await prescore(forged), { available: true });
  assert.deepEqual(sessions()[0], {
    payment: { amount: "625.00", currency: "SAR", buyer: { email: "buyer@example.com", phone: "+966500000001" } },
    lang: "ar", merchant_code: "MC",
  });
  tabby.reject = "order_amount_too_high";
  assert.deepEqual(await prescore(), { available: false });
  await saveCart(0);
  await assert.rejects(prescore(), /السلة فارغة/);
});

test("pre-scoring: Tabby errors keep it shown; bad phones and guests are refused", async () => {
  await saveCart();
  tabby.fail = () => json(500, {});
  assert.deepEqual(await prescore(), { available: true });
  tabby.fail = () => { throw new Error("timeout"); };
  assert.deepEqual(await prescore(), { available: true });
  for (const phone of ["", "0400000001", "+971500000001", "05000000012"]) {
    await assert.rejects(prescore({ phone }), /الجوال/);
  }
  await assert.rejects(call("Prescore", { phone: "0500000001" }, null), /تسجيل الدخول/);
});

test("pre-scoring: 20 calls and 3 phones per day", async () => {
  await saveCart();
  for (const n of [1, 2, 3]) await prescore({ phone: `050000000${n}` });
  await assert.rejects(prescore({ phone: "0500000004" }), /عدد المحاولات/);
  for (let i = 3; i < 20; i++) await prescore();
  await assert.rejects(prescore(), /عدد المحاولات/);
  assert.equal(sessions().length, 20);
  const limit = store.get("rate_limits/otaibiTabby_shop_buyer");
  limit.windowStart -= 25 * 60 * 60 * 1000;
  assert.deepEqual(await prescore(), { available: true });
});

test("session payload is complete and real, and saved before the redirect", async () => {
  const { orderId, paymentId } = await start();
  const { payment, merchant_urls, lang, merchant_code } = sessions()[0];
  assert.equal(lang + merchant_code, "arMC");
  assert.equal(payment.amount, "625.00");
  assert.deepEqual(payment.buyer, { name: "عميل", email: "buyer@example.com", phone: "+966500000001" });
  assert.deepEqual(payment.shipping_address, { city: "الرياض", address: "النخيل، الأمير سعود", zip: "RRRD2929" });
  assert.deepEqual(payment.order.items, [{
    title: "منتج", quantity: 2, unit_price: "300.00", reference_id: "p1",
    category: "ذبائح ومواشي", image_url: "https://img.example/1.jpg",
  }]);
  assert.equal(payment.order.shipping_amount, "25.00");
  assert.deepEqual(payment.buyer_history, {
    registered_since: "2026-01-14T10:22:31.000Z", loyalty_level: 0, is_email_verified: true,
  });
  assert.equal(merchant_urls.success, `https://shop.example/checkout?tabby=success&order_ref=${orderId}`);
  assert.equal(store.get(`pending_payments/tabby_shop_${orderId}`).paymentId, paymentId);
  assert.equal(order(orderId), undefined); // not an order, and no stock held, until paid
});

test("order_history sends each order's real status", async () => {
  const add = (id, month, patch) => store.set(`stores/shop/orders/${id}`, {
    userId: "buyer", total: 100, createdAt: { toDate: () => new Date(Date.UTC(2026, month, 1)) }, ...patch,
  });
  add("a", 0, { status: "delivered", paymentStatus: "paid" });
  add("b", 1, { status: "pending", paymentStatus: "paid" });
  add("c", 2, { status: "shipped" });
  add("d", 3, { status: "cancelled" });
  add("e", 4, { status: "delivered", paymentStatus: "refunded" });
  add("f", 5, { status: "pending" });
  store.set("stores/shop/orders/g", { ...order("a"), userId: "someone" });
  await start();
  const { order_history, buyer_history } = sessions()[0].payment;
  assert.deepEqual(order_history.map((o) => o.status), ["new", "refunded", "canceled", "processing", "processing", "complete"]);
  assert.deepEqual(order_history[5], { purchased_at: "2026-01-01T00:00:00.000Z", amount: "100.00", status: "complete" });
  assert.equal(buyer_history.loyalty_level, 1);
});

test("checkout refuses wrong totals, missing stock, incomplete address and rejections", async () => {
  await saveCart();
  await assert.rejects(checkout({ displayedTotal: 1 }), /تغيّر سعر/);
  await assert.rejects(checkout({ address: { ...ADDRESS, nationalAddress: "" } }), /العنوان/);
  store.get("stores/shop/products/p1").stock = 1;
  await assert.rejects(checkout(), /غير متوفرة/);
  store.get("stores/shop/products/p1").stock = 10;
  assert.equal(tabby.calls.length, 0);
  tabby.reject = "order_amount_too_low";
  assert.deepEqual(await checkout(), { status: "rejected", reason: "order_amount_too_low" });
  tabby.reject = "something_new";
  assert.deepEqual(await checkout(), { status: "rejected", reason: "not_available" });
  tabby.reject = null;
  tabby.fail = () => json(500, {});
  await assert.rejects(checkout(), /تعذّر الاتصال/);
  assert.ok(![...store.keys()].some((k) => k.startsWith("pending_payments/")));
});

test("webhook alone captures once and creates the paid order", async () => {
  const p = await start();
  assert.equal(await webhook(p, { event: "authorized" }), 200); // body lies: still CREATED
  assert.equal(order(p.orderId), undefined);
  p.payment.status = "AUTHORIZED";
  assert.equal(await webhook(p), 200);
  assert.deepEqual(captures()[0].body, { amount: "625.00", reference_id: `${p.orderId}-capture` });
  const paid = order(p.orderId);
  assert.equal(paid.paymentStatus, "paid");
  assert.equal(paid.tabbyPaymentId, p.paymentId);
  assert.equal(paid.total, 625);
  assert.equal(store.has("stores/shop/carts/buyer"), false);

  paid.status = "shipped"; // the store moved on; late duplicates must not undo it
  assert.equal(await webhook(p, { event: "closed" }), 200);
  assert.equal(await webhook(p, { event: "authorized" }), 200);
  assert.equal(captures().length, 1);
  assert.equal(order(p.orderId).status, "shipped");
  assert.equal(await status(p.orderId), "paid");
});

test("customer's return settles the payment without the webhook", async () => {
  const p = await start();
  assert.equal(await status(p.orderId), "pending");
  p.payment.status = "AUTHORIZED";
  assert.equal(await status(p.orderId), "paid");
  assert.equal(order(p.orderId).paymentStatus, "paid");
  await assert.rejects(status(p.orderId, "stranger"), /غير موجودة/);
});

test("lost capture response is recovered; a failed one asks Tabby to retry", async () => {
  const p = await start();
  p.payment.status = "AUTHORIZED";
  tabby.fail = (method) => method === "POST" && json(500, {});
  assert.equal(await webhook(p), 500);
  assert.equal(await status(p.orderId), "pending");
  assert.equal(order(p.orderId), undefined);
  tabby.fail = (method) => {
    if (method !== "POST") return null;
    p.payment.status = "CLOSED";
    p.payment.captures = [{ amount: "625.00", reference_id: `${p.orderId}-capture` }];
    throw new Error("timeout");
  };
  assert.equal(await webhook(p), 200);
  assert.equal(order(p.orderId).paymentStatus, "paid");
});

test("rejected, expired and closed-without-capture never become orders", async () => {
  for (const state of ["REJECTED", "EXPIRED", "CLOSED"]) {
    const p = await start();
    p.payment.status = state;
    assert.equal(await webhook(p, { event: state.toLowerCase() }), 200);
    assert.equal(await status(p.orderId), "failed");
    assert.equal(order(p.orderId), undefined);
    assert.ok(store.has("stores/shop/carts/buyer")); // cart kept for a retry
  }
  assert.equal(captures().length, 0);
  assert.equal(new Set(sessions().map((s) => s.payment.order.reference_id)).size, 3); // new session each time
});

test("payment that does not match the order is never captured", async () => {
  for (const patch of [{ amount: "1.00" }, { currency: "AED" }, { order: { reference_id: "other" } }]) {
    const p = await start();
    Object.assign(p.payment, { status: "AUTHORIZED", ...patch });
    assert.equal(await webhook(p), 500);
    assert.equal(order(p.orderId), undefined);
  }
  assert.equal(captures().length, 0);
});

test("dashboard refund reaches the order", async () => {
  const p = await start();
  p.payment.status = "AUTHORIZED";
  await webhook(p);
  p.payment.refunds = [{ amount: "25.00" }];
  await webhook(p, { event: "closed" });
  assert.equal(order(p.orderId).refundedAmount, 25);
  assert.equal(order(p.orderId).paymentStatus, "paid");
  p.payment.refunds.push({ amount: "600.00" });
  await webhook(p, { event: "closed" });
  assert.equal(order(p.orderId).paymentStatus, "refunded");
});

test("webhook authentication and unknown payments", async () => {
  const p = await start();
  p.payment.status = "AUTHORIZED";
  assert.equal(await webhook(p, { secret: "wrong" }), 401);
  assert.equal(await webhook(p, { secret: undefined, path: "/nostore" }), 404);
  assert.equal(await webhook(p, { path: "/shop/extra" }), 404);
  assert.equal(await webhook(p, { method: "GET" }), 405);
  assert.equal(await webhook({ ...p, orderId: "missing" }), 404);
  assert.equal(await webhook({ ...p, paymentId: "other" }), 404);
  assert.equal(order(p.orderId), undefined);
});

test("settings: verified with Tabby, secret never returned, no mixed keys", async () => {
  const input = { enabled: true, publicKey: "pk_test_2", secretKey: "sk_test_2", merchantCode: "MC2" };
  await assert.rejects(call("SaveSettings", input), /الأدمن/);
  await assert.rejects(call("SaveSettings", { ...input, publicKey: "pk_live" }, "boss"), /لا تخلط/);
  tabby.fail = () => json(401, {});
  await assert.rejects(call("SaveSettings", input, "boss"), /رفضت تابي/);
  assert.equal(store.get("stores/shop/settings/tabby").secretKey, "sk_test_1");
  tabby.fail = null;

  assert.deepEqual(await call("SaveSettings", input, "boss"), { enabled: true, isTest: true });
  assert.equal(tabby.webhooks[0].url, "https://us-central1-demo.cloudfunctions.net/otaibiTabbyWebhook/shop");
  assert.deepEqual(tabby.webhooks[0].header, { title: "X-Auth-Key", value: "hook" });
  assert.equal(tabby.calls.at(-1).headers["X-Merchant-Code"], "MC2");
  await call("SaveSettings", { ...input, secretKey: "" }, "boss"); // keeps the key, no second webhook
  assert.equal(tabby.webhooks.length, 1);
  assert.deepEqual(store.get("stores/shop/settings/store").tabbyPublic, { publicKey: "pk_test_2", merchantCode: "MC2" });
  assert.ok(!JSON.stringify(await call("GetSettings", {}, "boss")).includes("sk_"));

  const p = await start();
  await call("SaveSettings", { enabled: false }, "boss");
  assert.equal(store.get("stores/shop/settings/store").tabbyPublic, undefined);
  await assert.rejects(checkout(), /غير مفعّل/);
  p.payment.status = "AUTHORIZED"; // a payment in progress still settles
  assert.equal(await webhook(p), 200);
  assert.equal(order(p.orderId).paymentStatus, "paid");
});
