import * as crypto from 'crypto';

// Creates the default Firebase app before this module opens Firestore —
// see the comment in `./firebase.ts`.
import './firebase';

/**
 * Minimal Razorpay REST client used by the payment functions.
 *
 * The project deliberately talks to Razorpay over its documented HTTPS API
 * instead of pulling the Node SDK into the deployment package: the calls
 * used here (orders, payments, captures, refunds, payment links and order
 * lookups) are small, easy to test against a local mock server, and do not
 * add another dependency tree to the Cloud Function.
 *
 * Secrets are read lazily from the environment on each call. The local unit
 * tests start a mock API server and point `RAZORPAY_API_BASE_URL` at it;
 * production leaves the variable unset and uses api.razorpay.com.
 */

export interface RazorpayCredentials {
  keyId: string;
  keySecret: string;
}

export interface RazorpayOrder {
  id: string;
  entity?: string;
  amount: number;
  amount_paid?: number;
  amount_due?: number;
  currency: string;
  receipt?: string;
  status?: string;
  attempts?: number;
  notes?: Record<string, string>;
  created_at?: number;
}

export interface RazorpayPayment {
  id: string;
  entity?: string;
  amount: number;
  currency: string;
  status: string;
  order_id?: string | null;
  method?: string;
  captured?: boolean;
  amount_refunded?: number;
  refund_status?: string | null;
  error_code?: string | null;
  error_description?: string | null;
  error_reason?: string | null;
  notes?: Record<string, string>;
  created_at?: number;
}

export interface RazorpayRefund {
  id: string;
  entity?: string;
  amount: number;
  currency?: string;
  payment_id?: string;
  status?: string;
  created_at?: number;
}

export interface RazorpayPaymentLinkPayment {
  amount: number;
  created_at?: number;
  method?: string;
  payment_id: string;
  status?: string;
  amount_refunded?: number;
  refund_status?: string | null;
}

/**
 * A Razorpay QR Code (`POST /v1/payments/qr_codes`).
 *
 * A `upi_qr` is a direct UPI payment QR: scanning it with any UPI app opens
 * the pay screen for Razorpay's acquiring VPA, so the payment settles into
 * the same Razorpay account and triggers the usual webhooks. Creating one is
 * an on-demand Razorpay feature which must be enabled on the account first.
 */
export interface RazorpayQrCode {
  id: string;
  entity?: string;
  created_at?: number;
  name?: string;
  usage?: string;
  type?: string;
  image_url?: string;
  /** Raw QR content (`upi://pay?...`), when Razorpay enables `qr_image_content`. */
  image_content?: string;
  payment_amount?: number | null;
  status?: string;
  description?: string;
  fixed_amount?: boolean;
  payments_amount_received?: number;
  payments_count_received?: number;
  notes?: Record<string, string>;
  close_by?: number | null;
  closed_at?: number | null;
  close_reason?: string | null;
  customer_id?: string | null;
  [key: string]: any;
}

/** One payment in `GET /v1/payments/qr_codes/:id/payments`. */
export interface RazorpayQrPayment {
  id: string;
  entity?: string;
  amount: number;
  currency?: string;
  status?: string;
  method?: string;
  order_id?: string | null;
  notes?: Record<string, string>;
  created_at?: number;
  [key: string]: any;
}

export interface RazorpayPaymentLink {
  id: string;
  entity?: string;
  amount: number;
  amount_paid?: number;
  currency: string;
  status: string;
  reference_id?: string;
  short_url?: string;
  description?: string;
  expire_by?: number;
  expired_at?: number | null;
  cancelled_at?: number | null;
  paid_at?: number | null;
  created_at?: number;
  customer?: Record<string, any>;
  notes?: Record<string, string>;
  payments?: RazorpayPaymentLinkPayment[] | null;
  order_id?: string | null;
  upi_link?: boolean | string;
  [key: string]: any;
}

/** Raised when the Razorpay keys are missing from the environment. */
export class RazorpayNotConfiguredError extends Error {
  constructor(message = 'Razorpay credentials are not configured') {
    super(message);
    this.name = 'RazorpayNotConfiguredError';
  }
}

/** A non-2xx answer (or a transport failure) from the Razorpay API. */
export class RazorpayApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly description: string;
  readonly field: string;

  constructor(params: {
    statusCode: number;
    code: string;
    description: string;
    field?: string;
  }) {
    super(
      `Razorpay API error (${params.statusCode} ${params.code}): ${params.description}`,
    );
    this.name = 'RazorpayApiError';
    this.statusCode = params.statusCode;
    this.code = params.code;
    this.description = params.description;
    this.field = params.field || '';
  }
}

export function readRazorpayCredentials(): RazorpayCredentials | null {
  const keyId = String(process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = String(process.env.RAZORPAY_KEY_SECRET || '').trim();
  if (!keyId || !keySecret) return null;
  return { keyId, keySecret };
}

export function requireRazorpayCredentials(): RazorpayCredentials {
  const credentials = readRazorpayCredentials();
  if (!credentials) {
    throw new RazorpayNotConfiguredError();
  }
  return credentials;
}

export function readRazorpayWebhookSecret(): string | null {
  const secret = String(process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  return secret || null;
}

export function razorpayApiBaseUrl(): string {
  const raw = String(
    process.env.RAZORPAY_API_BASE_URL || 'https://api.razorpay.com/v1',
  ).trim();
  return raw.replace(/\/+$/, '');
}

function parseErrorBody(text: string): Record<string, any> {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, any>) : {};
  } catch (_) {
    return {};
  }
}

async function razorpayRequest<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, any>,
  extraHeaders: Record<string, string> = {},
): Promise<T> {
  const { keyId, keySecret } = requireRazorpayCredentials();
  const authorization = Buffer.from(`${keyId}:${keySecret}`).toString(
    'base64',
  );
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  const url = `${razorpayApiBaseUrl()}${path}`;

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Basic ${authorization}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...extraHeaders,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (error) {
    const aborted =
      error instanceof Error &&
      (error.name === 'AbortError' || controller.signal.aborted);
    throw new RazorpayApiError({
      statusCode: 0,
      code: aborted ? 'timeout' : 'network_error',
      description: aborted
        ? 'The payment provider did not answer in time.'
        : 'The payment provider could not be reached.',
    });
  } finally {
    clearTimeout(timeout);
  }

  const text = await response.text();
  if (!response.ok) {
    const parsed = parseErrorBody(text);
    const detail =
      parsed.error && typeof parsed.error === 'object'
        ? (parsed.error as Record<string, any>)
        : {};
    throw new RazorpayApiError({
      statusCode: response.status,
      code: String(detail.code || `http_${response.status}`),
      description: String(
        detail.description ||
          parsed.message ||
          `Razorpay rejected the request (${response.status})`,
      ),
      field: String(detail.field || ''),
    });
  }

  try {
    return JSON.parse(text) as T;
  } catch (_) {
    throw new RazorpayApiError({
      statusCode: response.status,
      code: 'invalid_response',
      description: 'The payment provider returned an unreadable response.',
    });
  }
}

/** Creates a Razorpay order. Amount is in the smallest currency unit (paise). */
export async function createRazorpayOrder(params: {
  amountPaise: number;
  currency: string;
  receipt: string;
  notes?: Record<string, string>;
}): Promise<RazorpayOrder> {
  return razorpayRequest<RazorpayOrder>('POST', '/orders', {
    amount: params.amountPaise,
    currency: params.currency,
    receipt: params.receipt,
    notes: params.notes || {},
    // Capture the payment as soon as it is authorised. The verify callable
    // still performs an explicit capture for payments which were only
    // authorised, so an older order or a dashboard setting cannot leave the
    // money un-captured.
    payment_capture: 1,
  });
}

export async function fetchRazorpayOrder(
  orderId: string,
): Promise<RazorpayOrder> {
  return razorpayRequest<RazorpayOrder>(
    'GET',
    `/orders/${encodeURIComponent(orderId)}`,
  );
}

/**
 * Creates a Razorpay Payment Link.
 *
 * The link is hosted by Razorpay and is payable through UPI apps, cards,
 * netbanking and wallets. The app renders its `short_url` as a QR code and
 * polls the link (or receives the webhook) before settling the booking. The
 * link is created as a Standard Payment Link (not UPI-only) so it works on
 * every platform, including phones that scan the QR from another device.
 *
 * `expireBy` is a Unix timestamp in seconds; Razorpay requires it to be at
 * least 15 minutes in the future.
 */
export async function createRazorpayPaymentLink(params: {
  amountPaise: number;
  currency: string;
  referenceId: string;
  description: string;
  expireBy: number;
  customer?: {
    name?: string;
    email?: string;
    contact?: string;
  };
  /**
   * Business name shown in the Checkout section of the Payment Link's
   * payment request page (`options.checkout.name`). Without it Razorpay
   * falls back to the account's display name, which for an individually
   * onboarded account is the owner's personal name.
   */
  businessName?: string;
  notes?: Record<string, string>;
}): Promise<RazorpayPaymentLink> {
  const body: Record<string, any> = {
    amount: params.amountPaise,
    currency: params.currency,
    accept_partial: false,
    reference_id: params.referenceId,
    description: params.description,
    expire_by: params.expireBy,
    notify: { sms: false, email: false },
    reminder_enable: false,
    notes: params.notes || {},
  };
  const businessName = String(params.businessName || '').trim();
  if (businessName) {
    body.options = { checkout: { name: businessName } };
  }
  if (params.customer) {
    const customer: Record<string, string> = {};
    if (params.customer.name) customer.name = params.customer.name;
    if (params.customer.email) customer.email = params.customer.email;
    if (params.customer.contact) customer.contact = params.customer.contact;
    if (Object.keys(customer).length > 0) body.customer = customer;
  }
  return razorpayRequest<RazorpayPaymentLink>('POST', '/payment_links', body);
}

export async function fetchRazorpayPaymentLink(
  linkId: string,
): Promise<RazorpayPaymentLink> {
  return razorpayRequest<RazorpayPaymentLink>(
    'GET',
    `/payment_links/${encodeURIComponent(linkId)}`,
  );
}

/** Cancels a Payment Link which is still in the `created` state. */
export async function cancelRazorpayPaymentLink(
  linkId: string,
): Promise<RazorpayPaymentLink> {
  return razorpayRequest<RazorpayPaymentLink>(
    'POST',
    `/payment_links/${encodeURIComponent(linkId)}/cancel`,
  );
}

/**
 * Creates a single-use, fixed-amount direct UPI QR Code.
 *
 * The QR accepts a payment only through UPI apps and is payable for exactly
 * `amountPaise`; Razorpay closes it automatically once paid (or at
 * `expireBy`). `expireBy` must be between 2 minutes and 2 hours from now.
 */
export async function createRazorpayQrCode(params: {
  amountPaise: number;
  description: string;
  name?: string;
  expireBy: number;
  notes?: Record<string, string>;
}): Promise<RazorpayQrCode> {
  return razorpayRequest<RazorpayQrCode>('POST', '/payments/qr_codes', {
    type: 'upi_qr',
    name: params.name || 'DormDost platform fee',
    usage: 'single_use',
    fixed_amount: true,
    payment_amount: params.amountPaise,
    description: params.description,
    close_by: params.expireBy,
    notes: params.notes || {},
  });
}

export async function fetchRazorpayQrCode(
  qrCodeId: string,
): Promise<RazorpayQrCode> {
  return razorpayRequest<RazorpayQrCode>(
    'GET',
    `/payments/qr_codes/${encodeURIComponent(qrCodeId)}`,
  );
}

export async function fetchRazorpayQrPayments(
  qrCodeId: string,
): Promise<RazorpayQrPayment[]> {
  const collection = await razorpayRequest<{
    entity?: string;
    count?: number;
    items?: RazorpayQrPayment[];
  }>(
    'GET',
    `/payments/qr_codes/${encodeURIComponent(qrCodeId)}/payments?count=10`,
  );
  return Array.isArray(collection?.items) ? collection.items : [];
}

/** Closes an active QR Code so it can no longer accept a payment. */
export async function closeRazorpayQrCode(
  qrCodeId: string,
): Promise<RazorpayQrCode> {
  return razorpayRequest<RazorpayQrCode>(
    'POST',
    `/payments/qr_codes/${encodeURIComponent(qrCodeId)}/close`,
    {},
  );
}

export async function fetchRazorpayPayment(
  paymentId: string,
): Promise<RazorpayPayment> {
  return razorpayRequest<RazorpayPayment>(
    'GET',
    `/payments/${encodeURIComponent(paymentId)}`,
  );
}

export async function captureRazorpayPayment(
  paymentId: string,
  amountPaise: number,
  currency: string,
): Promise<RazorpayPayment> {
  return razorpayRequest<RazorpayPayment>(
    'POST',
    `/payments/${encodeURIComponent(paymentId)}/capture`,
    { amount: amountPaise, currency },
  );
}

/**
 * Refunds a payment.
 *
 * The idempotency header is supported on Indian accounts and makes retries
 * of the same refund safe: a timeout followed by a retry reuses the same
 * key and can never refund twice. The caller is responsible for persisting
 * the key before calling this function.
 */
export async function refundRazorpayPayment(params: {
  paymentId: string;
  amountPaise: number;
  idempotencyKey: string;
}): Promise<RazorpayRefund> {
  return razorpayRequest<RazorpayRefund>(
    'POST',
    `/payments/${encodeURIComponent(params.paymentId)}/refund`,
    { amount: params.amountPaise },
    { 'X-Refund-Idempotency': params.idempotencyKey },
  );
}

function hexBuffersMatch(expectedHex: string, suppliedHex: string): boolean {
  const expected = expectedHex.trim().toLowerCase();
  const supplied = suppliedHex.trim().toLowerCase();
  // Both values have to be a lowercase hexadecimal digest of the same size.
  // Comparing decoded bytes avoids leaking the expected digest through the
  // comparison time.
  const expectedBuffer = Buffer.from(expected, 'hex');
  const suppliedBuffer = Buffer.from(supplied, 'hex');
  if (expectedBuffer.length === 0) return false;
  if (expectedBuffer.length !== suppliedBuffer.length) return false;
  return crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
}

/**
 * Verifies the signature returned by Razorpay Checkout on the client.
 *
 * Razorpay signs `order_id|payment_id` with the key secret using
 * HMAC-SHA256. The client cannot be trusted to send a valid signature and
 * the check happens on the server, before the payment is even fetched.
 */
export function verifyRazorpayCheckoutSignature(params: {
  orderId: string;
  paymentId: string;
  signature: string;
  keySecret: string;
}): boolean {
  if (!params.orderId || !params.paymentId || !params.signature) return false;
  if (!/^[0-9a-f]+$/i.test(params.signature.trim())) return false;
  const expected = crypto
    .createHmac('sha256', params.keySecret)
    .update(`${params.orderId}|${params.paymentId}`)
    .digest('hex');
  return hexBuffersMatch(expected, params.signature);
}

/**
 * Verifies the `X-Razorpay-Signature` header of a webhook.
 *
 * The HMAC has to be computed over the exact raw request body; parsing and
 * re-serialising the JSON changes whitespace and breaks a valid signature.
 */
export function verifyRazorpayWebhookSignature(params: {
  rawBody: Buffer | string;
  signature: string | undefined;
  webhookSecret: string;
}): boolean {
  if (!params.signature || !params.webhookSecret) return false;
  const candidate = params.signature.trim();
  if (!/^[0-9a-f]+$/i.test(candidate)) return false;
  const expected = crypto
    .createHmac('sha256', params.webhookSecret)
    .update(params.rawBody)
    .digest('hex');
  return hexBuffersMatch(expected, candidate);
}
