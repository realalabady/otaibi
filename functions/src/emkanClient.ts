/**
 * Emkan BNPL API client — "Merchant Integration Guide" v1.6.
 *
 * Unlike the Tamara/Tabby clients, credentials are passed into every call
 * instead of living in module globals, so stores sharing one Functions
 * deployment can never use each other's keys.
 */

export type EmkanEnvironment = "uat" | "production";

export interface EmkanCredentials {
  environment: EmkanEnvironment;
  merchantId: string;
  /** API Key */
  username: string;
  /** API Secret */
  password: string;
  /** Read from Emkan's merchant configuration, never asked from the admin. */
  merchantCode: string;
}

// The guide only documents the UAT path; "/retail" is its live counterpart.
const BASE_URLS: Record<EmkanEnvironment, string> = {
  uat: "https://uat-gw-pub.emkanfinance.com.sa/retail-uat",
  production: "https://gw-pub.emkanfinance.com.sa/retail",
};
const SUCCESS_CODE = "I000000";
const REQUEST_TIMEOUT_MS = 25_000;

export class EmkanApiError extends Error {
  constructor(
    message: string,
    /** Emkan error code (e.g. BNPLO-2001), when the API returned one. */
    readonly code?: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "EmkanApiError";
  }
}

const ARABIC_ERRORS: Record<string, string> = {
  "BNPLO-2000": "رقم الطلب غير موجود لدى إمكان",
  "BNPLO-2001": "المبلغ المطلوب أقل من الحد الأدنى لإمكان",
  "BNPLO-2002": "المبلغ المطلوب أعلى من الحد الأقصى لإمكان",
  "BNPLO-2003": "التاجر غير موجود لدى إمكان",
  "BNPLO-2004": "بيانات الدخول إلى إمكان غير صحيحة",
  "BNPLO-2012": "رمز التاجر غير مرتبط برقم التاجر",
  "31": "رقم التاجر غير موجود في سجلات إمكان",
  "106": "رقم الطلب غير موجود لدى إمكان",
  "141": "رقم التمويل غير موجود لدى إمكان",
  "218": "مبلغ الاسترداد أكبر من مبلغ الطلب",
  "219": "انتهت فترة الاسترداد حسب سياسة الاسترداد",
  "221": "لا يمكن الاسترداد لأن العميل سدد كامل مستحقاته لدى إمكان",
  "222": "الاسترداد متاح للطلبات المكتملة فقط",
  "224": "لا يمكن الاسترداد لأن العميل سدد كامل مستحقاته لدى إمكان",
  "226": "يوجد طلب استرداد قيد المعالجة لهذا الطلب",
  "227": "تم استرداد هذا الطلب مسبقاً",
  "2012": "رمز التاجر غير مرتبط برقم التاجر",
  "2014": "يرجى الانتظار قليلاً قبل طلب استرداد آخر",
  "3000": "لا يمكن إلغاء الطلب في هذه المرحلة",
};

/** Arabic message for a failed call, safe to show in the UI. */
export function describeEmkanError(error: unknown): string {
  if (error instanceof EmkanApiError) {
    if (error.code && ARABIC_ERRORS[error.code]) return ARABIC_ERRORS[error.code];
    if (error.httpStatus === 401 || error.httpStatus === 403) {
      return "رفضت إمكان بيانات الدخول أو عنوان IP الخاص بالخادم";
    }
  }
  return "تعذّر الاتصال بإمكان، حاول مرة أخرى بعد قليل";
}

interface RequestOptions {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: object;
}

async function emkanRequest(
  creds: EmkanCredentials,
  callerReference: string,
  { method, path, query, headers, body }: RequestOptions,
): Promise<Record<string, any>> {
  const search = query ? `?${new URLSearchParams(query)}` : "";
  const auth = Buffer.from(`${creds.username}:${creds.password}`).toString(
    "base64",
  );

  let response: Response;
  let text: string;
  try {
    response = await fetch(
      `${BASE_URLS[creds.environment]}${path}${search}`,
      {
        method,
        headers: {
          Authorization: `Basic ${auth}`,
          Accept: "application/json",
          "Content-Type": "application/json",
          channel: "BNPL",
          language: "EN",
          "caller-reference-number": callerReference,
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    text = await response.text();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new EmkanApiError(`Emkan ${method} ${path} failed: ${reason}`);
  }

  let data: Record<string, any> = {};
  try {
    data = JSON.parse(text) || {};
  } catch {
    // Gateways answer with HTML/plain text on 401/5xx; handled below.
  }

  const code = data.code === undefined ? undefined : String(data.code);
  if (!response.ok || code !== SUCCESS_CODE) {
    throw new EmkanApiError(
      `Emkan ${method} ${path} -> HTTP ${response.status} ${code ?? ""} ${data.description ?? ""}`.trim(),
      code,
      response.status,
    );
  }
  return data;
}

// ==================== 5.3.1 Merchant configuration ====================

export interface EmkanMerchantConfig {
  minAmount: number;
  maxAmount: number;
  installments: number;
  /** Absent in some responses; only an explicit non-ACTIVE value is a stop. */
  active: boolean;
  merchantCode: string;
}

export async function getMerchantConfig(
  creds: EmkanCredentials,
  callerReference: string,
): Promise<EmkanMerchantConfig> {
  const data = await emkanRequest(creds, callerReference, {
    method: "GET",
    path: `/bnpl/partner-management/v1/${encodeURIComponent(creds.merchantId)}/merchantConfig`,
  });
  return {
    minAmount: Number(data.orderLowerLimit),
    maxAmount: Number(data.orderUpperLimit),
    installments: Number(data.allowedInstallments),
    active: !data.serviceStatus || data.serviceStatus === "ACTIVE",
    merchantCode: String(data.merchantCode ?? "").trim(),
  };
}

// ==================== 5.3.2 Create order ====================

export interface CreateEmkanOrderInput {
  orderId: string;
  billAmount: number;
  /** 5XXXXXXXX */
  mobileNumber: string;
  successRedirectionUrl: string;
  failureRedirectionUrl: string;
  callbackUrl: string;
  expiresInMinutes: number;
  items: Array<{ name: string; price: number; quantity: number }>;
}

export async function createOrder(
  creds: EmkanCredentials,
  callerReference: string,
  input: CreateEmkanOrderInput,
): Promise<{ orderCode: string; paymentUrl: string }> {
  const { items, ...order } = input;
  const data = await emkanRequest(creds, callerReference, {
    method: "POST",
    path: "/bnpl/bff/v1/order-create",
    headers: {
      MERCHANT_CODE: creds.merchantCode,
      "origin-source-channel": creds.merchantCode,
    },
    body: {
      ...order,
      // The guide's table says String, but its working samples send a number.
      merchantId: /^\d+$/.test(creds.merchantId)
        ? Number(creds.merchantId)
        : creds.merchantId,
      orderItems: items.map((item) => ({
        itemName: item.name,
        itemPrice: item.price,
        quantity: item.quantity,
      })),
    },
  });

  const orderCode = String(data.orderId ?? "");
  const paymentUrl = normalizePaymentUrl(data.paymentURL);
  if (!orderCode || !paymentUrl) {
    throw new EmkanApiError("Emkan create order returned no usable payment URL");
  }
  return { orderCode, paymentUrl };
}

/** Adds the scheme the guide sometimes omits; rejects non-Emkan hosts. */
function normalizePaymentUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const value = raw.trim();
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    return url.protocol === "https:" &&
      url.hostname.endsWith(".emkanfinance.com.sa")
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

// ==================== 5.3.3 Order status ====================

export async function getOrderStatus(
  creds: EmkanCredentials,
  callerReference: string,
  orderCode: string,
): Promise<string> {
  const data = await emkanRequest(creds, callerReference, {
    method: "GET",
    path: `/bnpl/bff/v1/order-status/${encodeURIComponent(orderCode)}`,
    query: { merchantId: creds.merchantId },
  });
  return String(data.statusCode ?? "").toUpperCase();
}

// ==================== 5.3.4 / 5.3.5 Refunds ====================

export async function submitRefund(
  creds: EmkanCredentials,
  callerReference: string,
  orderCode: string,
  amount: number,
): Promise<void> {
  await emkanRequest(creds, callerReference, {
    method: "POST",
    path: "/bnpl/bff/v1/order/refund/submit",
    body: {
      orderCode,
      merchantCode: creds.merchantCode,
      merchantId: creds.merchantId,
      refundAmount: String(amount),
    },
  });
}

export interface EmkanRefundDetails {
  orderAmount: number;
  refundedAmount: number;
  remainingAmount: number;
}

export async function getRefundDetails(
  creds: EmkanCredentials,
  callerReference: string,
  orderCode: string,
): Promise<EmkanRefundDetails> {
  const data = await emkanRequest(creds, callerReference, {
    method: "GET",
    path: `/bnpl/bff/v1/order/refund-details/${encodeURIComponent(orderCode)}`,
    query: { merchantCode: creds.merchantCode, merchantId: creds.merchantId },
  });
  const details = {
    orderAmount: Number(data.orderAmount),
    refundedAmount: Number(data.totalCancelledAmount),
    remainingAmount: Number(data.remainingOrderAmount),
  };
  if (Object.values(details).some((n) => !Number.isFinite(n))) {
    throw new EmkanApiError("Emkan refund details returned invalid amounts");
  }
  return details;
}

// ==================== 5.3.6 Cancel order ====================

export async function cancelOrder(
  creds: EmkanCredentials,
  callerReference: string,
  orderCode: string,
): Promise<void> {
  await emkanRequest(creds, callerReference, {
    method: "POST",
    path: "/bnpl/bnpl-bff/order/v1/cancelOrder",
    headers: { MERCHANT_CODE: creds.merchantCode },
    body: { orderCode, merchantId: creds.merchantId },
  });
}
