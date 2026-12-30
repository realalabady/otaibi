/**
 * Tabby Pay-in-4 API client (custom integration, Saudi Arabia).
 * https://docs.tabby.ai/pay-in-4-custom-integration
 *
 * Credentials are passed into every call, never kept in module state, so stores
 * sharing a warm instance cannot use each other's keys. Test and live share the
 * same URL; the key decides which one is used.
 */

const BASE_URL = "https://api.tabby.sa";
const TIMEOUT_MS = 15_000;

export interface TabbyCredentials {
  secretKey: string;
  merchantCode: string;
}

export interface TabbyPayment {
  id: string;
  status: "CREATED" | "AUTHORIZED" | "CLOSED" | "REJECTED" | "EXPIRED";
  amount: string;
  currency: string;
  order?: { reference_id?: string };
  captures?: { amount: string; reference_id?: string }[];
  refunds?: { amount: string }[];
}

export interface TabbySession {
  status: string;
  payment?: { id?: string };
  configuration?: {
    available_products?: { installments?: { web_url?: string }[] };
    products?: { installments?: { rejection_reason?: string | null } };
  };
}

interface TabbyWebhook {
  id: string;
  url: string;
}

export class TabbyApiError extends Error {
  constructor(
    message: string,
    /** Unset for timeouts and network failures. */
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "TabbyApiError";
  }
}

async function request<T>(
  creds: TabbyCredentials,
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${creds.secretKey}`,
        "Content-Type": "application/json",
        ...(path.startsWith("/api/v1/webhooks")
          ? { "X-Merchant-Code": creds.merchantCode }
          : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new TabbyApiError(`Tabby ${method} ${path} unreachable: ${error}`);
  }
  const text = await response.text();
  if (!response.ok) {
    throw new TabbyApiError(
      `Tabby ${method} ${path} -> ${response.status}: ${text.slice(0, 500)}`,
      response.status,
    );
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new TabbyApiError(`Tabby ${method} ${path} returned invalid JSON`);
  }
}

/** Used for both pre-scoring (minimal payload) and real sessions (full payload). */
export const createSession = (
  creds: TabbyCredentials,
  payload: { payment: object; lang: "ar"; merchant_urls?: object },
) =>
  request<TabbySession>(creds, "POST", "/api/v2/checkout", {
    ...payload,
    merchant_code: creds.merchantCode,
  });

export const getPayment = (creds: TabbyCredentials, paymentId: string) =>
  request<TabbyPayment>(
    creds,
    "GET",
    `/api/v2/payments/${encodeURIComponent(paymentId)}`,
  );

/** `referenceId` is Tabby's idempotency key: a retry with it never captures twice. */
export const capturePayment = (
  creds: TabbyCredentials,
  paymentId: string,
  amount: string,
  referenceId: string,
) =>
  request<TabbyPayment>(
    creds,
    "POST",
    `/api/v2/payments/${encodeURIComponent(paymentId)}/captures`,
    { amount, reference_id: referenceId },
  );

/** Creates our webhook, or refreshes its secret header if it already exists. */
export async function upsertWebhook(
  creds: TabbyCredentials,
  url: string,
  header: { title: string; value: string },
): Promise<string> {
  const existing = await request<TabbyWebhook[]>(creds, "GET", "/api/v1/webhooks");
  const mine = existing.find((hook) => hook.url === url);
  const saved = await (mine
    ? request<TabbyWebhook>(creds, "PUT", `/api/v1/webhooks/${mine.id}`, { url, header })
    : request<TabbyWebhook>(creds, "POST", "/api/v1/webhooks", { url, header }));
  return saved.id;
}
