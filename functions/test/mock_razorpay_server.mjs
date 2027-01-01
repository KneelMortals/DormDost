// Local mock of the Razorpay REST API used by the integration regressions.
//
// The mock validates Basic auth and the refund idempotency header, keeps
// deterministic in-memory state and lets tests queue provider failures or
// transform an order response. It listens on an ephemeral loopback port and
// points RAZORPAY_API_BASE_URL at itself.

import http from 'node:http';
import crypto from 'node:crypto';
import QRCode from 'qrcode';

export async function startMockRazorpay() {
  const keyId = 'rzp_test_dormdost';
  const keySecret = 'dormdost_test_secret_1234567890';
  const webhookSecret = 'dormdost_test_webhook_1234567890';

  process.env.RAZORPAY_KEY_ID = keyId;
  process.env.RAZORPAY_KEY_SECRET = keySecret;
  process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;

  const state = {
    orders: new Map(),
    payments: new Map(),
    paymentLinks: new Map(),
    refundsByKey: new Map(),
    qrCodes: new Map(),
    qrPayments: new Map(),
    qrImages: new Map(),
    qrEnabled: false,
    orderRequests: [],
    paymentFetchRequests: [],
    paymentLinkRequests: [],
    paymentLinkFetchRequests: [],
    paymentLinkCancelRequests: [],
    qrCodeRequests: [],
    qrCodeFetchRequests: [],
    qrCodePaymentsRequests: [],
    qrCodeCloseRequests: [],
    captureRequests: [],
    refundAttempts: [],
    failureQueues: {
      order: [],
      payment: [],
      capture: [],
      refund: [],
      paymentLink: [],
      paymentLinkFetch: [],
      qrCode: [],
      qrCodeFetch: [],
      qrCodePayments: [],
      qrCodeClose: [],
    },
    orderTransforms: [],
    qrCodeTransforms: [],
    nextOrder: 1,
    nextPayment: 1,
    nextRefund: 1,
    nextPaymentLink: 1,
    nextQr: 1,
  };

  const expectedAuth =
    'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');

  function takeFailure(kind) {
    const queue = state.failureQueues[kind];
    return queue.length ? queue.shift() : null;
  }

  function send(res, status, payload) {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(payload));
  }

  function fail(res, failure) {
    send(res, failure.status || 500, {
      error: {
        code: failure.code || 'SERVER_ERROR',
        description: failure.description || 'Mock Razorpay failure',
        ...(failure.field ? { field: failure.field } : {}),
      },
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');

    // QR poster images are public on Razorpay's CDN (rzp.io), so this route
    // is served before the API auth check.
    let match = url.pathname.match(/^\/mock-qr-image\/([^/]+)\.png$/);
    if (match && (req.method || 'GET') === 'GET') {
      const qrId = decodeURIComponent(match[1]);
      const image = state.qrImages.get(qrId);
      if (!image) {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'image/png');
      res.end(image);
      return;
    }

    if (req.headers.authorization !== expectedAuth) {
      send(res, 401, {
        error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' },
      });
      return;
    }

    const method = req.method || 'GET';
    try {
      if (method === 'POST' && url.pathname === '/payments/qr_codes') {
        const body = raw ? JSON.parse(raw) : {};
        state.qrCodeRequests.push(body);
        const failure = takeFailure('qrCode');
        if (failure) return fail(res, failure);
        if (!state.qrEnabled) {
          return fail(res, {
            status: 500,
            code: 'SERVER_ERROR',
            description: 'QR Codes is not enabled for this account',
          });
        }
        const now = Math.floor(Date.now() / 1000);
        if (
          body.type !== 'upi_qr' ||
          body.usage !== 'single_use' ||
          body.fixed_amount !== true ||
          !Number.isInteger(body.payment_amount) ||
          body.payment_amount <= 0 ||
          !Number.isFinite(Number(body.close_by)) ||
          Number(body.close_by) < now + 120 ||
          Number(body.close_by) > now + 7200
        ) {
          return send(res, 400, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'Invalid QR code request',
            },
          });
        }
        const id = `qr_MOCK${String(state.nextQr++).padStart(6, '0')}`;
        const upiUri =
          `upi://pay?pa=rpy.mockdormdost@icici&pn=${encodeURIComponent(
            body.name || 'DormDost',
          )}&tr=RZP${id.slice(3)}&tn=${encodeURIComponent(
            body.description || 'Payment',
          )}&cu=INR&mc=5811&am=${body.payment_amount / 100}`;
        let qr = {
          id,
          entity: 'qr_code',
          created_at: now,
          name: body.name || '',
          usage: body.usage,
          type: body.type,
          image_url: `${baseUrl}/mock-qr-image/${id}.png`,
          payment_amount: body.payment_amount,
          status: 'active',
          description: body.description || '',
          fixed_amount: body.fixed_amount === true,
          payments_amount_received: 0,
          payments_count_received: 0,
          notes: body.notes || {},
          customer_id: body.customer_id || null,
          close_by: Number(body.close_by),
          closed_at: null,
          close_reason: null,
        };
        const transform = state.qrCodeTransforms.shift();
        if (transform) qr = transform(qr, { upiUri }) || qr;
        const imagePng = await QRCode.toBuffer(upiUri, {
          type: 'png',
          width: 320,
          margin: 2,
        });
        state.qrCodes.set(id, qr);
        state.qrImages.set(id, imagePng);
        return send(res, 200, qr);
      }

      if (method === 'POST' && url.pathname === '/orders') {
        const body = raw ? JSON.parse(raw) : {};
        state.orderRequests.push(body);
        const failure = takeFailure('order');
        if (failure) return fail(res, failure);

        let order = {
          id: `order_MOCK${String(state.nextOrder++).padStart(6, '0')}`,
          entity: 'order',
          amount: body.amount,
          amount_paid: 0,
          amount_due: body.amount,
          currency: body.currency,
          receipt: body.receipt,
          status: 'created',
          attempts: 0,
          notes: body.notes || {},
          created_at: Math.floor(Date.now() / 1000),
        };
        const transform = state.orderTransforms.shift();
        if (transform) order = transform(order) || order;
        state.orders.set(order.id, order);
        return send(res, 200, order);
      }

      let match = url.pathname.match(/^\/orders\/([^/]+)$/);
      if (match && method === 'GET') {
        const orderId = decodeURIComponent(match[1]);
        const order = state.orders.get(orderId);
        if (!order) {
          return send(res, 404, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'The order id does not exist',
            },
          });
        }
        return send(res, 200, order);
      }

      if (method === 'POST' && url.pathname === '/payment_links') {
        const body = raw ? JSON.parse(raw) : {};
        state.paymentLinkRequests.push(body);
        const failure = takeFailure('paymentLink');
        if (failure) return fail(res, failure);
        const now = Math.floor(Date.now() / 1000);
        if (
          !Number.isInteger(body.amount) ||
          body.amount <= 0 ||
          String(body.currency || '').toUpperCase() !== 'INR' ||
          !body.reference_id ||
          typeof body.reference_id !== 'string' ||
          body.reference_id.length > 40 ||
          !Number.isFinite(Number(body.expire_by)) ||
          Number(body.expire_by) < now + 900
        ) {
          return send(res, 400, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'Invalid payment link request',
            },
          });
        }
        const id = `plink_MOCK${String(state.nextPaymentLink++).padStart(6, '0')}`;
        const link = {
          id,
          entity: 'payment_link',
          amount: body.amount,
          amount_paid: 0,
          currency: body.currency,
          status: 'created',
          reference_id: body.reference_id,
          short_url: `https://rzp.io/rzp/${id.slice(-8)}`,
          description: body.description || '',
          expire_by: Number(body.expire_by),
          expired_at: 0,
          cancelled_at: 0,
          created_at: now,
          customer: body.customer || {},
          notes: body.notes || {},
          notify: body.notify || { sms: false, email: false },
          reminder_enable: body.reminder_enable === true,
          accept_partial: body.accept_partial === true,
          order_id: null,
          payments: null,
          upi_link: body.upi_link || false,
        };
        state.paymentLinks.set(id, link);
        return send(res, 200, link);
      }

      match = url.pathname.match(/^\/payment_links\/([^/]+)\/cancel$/);
      if (match && method === 'POST') {
        const linkId = decodeURIComponent(match[1]);
        state.paymentLinkCancelRequests.push(linkId);
        const link = state.paymentLinks.get(linkId);
        if (!link) {
          return send(res, 404, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'The payment link id does not exist',
            },
          });
        }
        if (link.status !== 'created') {
          return send(res, 400, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'Only links in created status can be cancelled',
            },
          });
        }
        link.status = 'cancelled';
        link.cancelled_at = Math.floor(Date.now() / 1000);
        return send(res, 200, link);
      }

      match = url.pathname.match(/^\/payment_links\/([^/]+)$/);
      if (match && method === 'GET') {
        const linkId = decodeURIComponent(match[1]);
        state.paymentLinkFetchRequests.push(linkId);
        const failure = takeFailure('paymentLinkFetch');
        if (failure) return fail(res, failure);
        const link = state.paymentLinks.get(linkId);
        if (!link) {
          return send(res, 404, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'The payment link id does not exist',
            },
          });
        }
        return send(res, 200, link);
      }

      match = url.pathname.match(/^\/payments\/qr_codes\/([^/]+)\/payments$/);
      if (match && method === 'GET') {
        const qrId = decodeURIComponent(match[1]);
        state.qrCodePaymentsRequests.push(qrId);
        const failure = takeFailure('qrCodePayments');
        if (failure) return fail(res, failure);
        const qr = state.qrCodes.get(qrId);
        if (!qr) {
          return send(res, 404, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'The QR code id does not exist',
            },
          });
        }
        const items = state.qrPayments.get(qrId) || [];
        return send(res, 200, {
          entity: 'collection',
          count: items.length,
          items,
        });
      }

      match = url.pathname.match(/^\/payments\/qr_codes\/([^/]+)\/close$/);
      if (match && method === 'POST') {
        const qrId = decodeURIComponent(match[1]);
        state.qrCodeCloseRequests.push(qrId);
        const failure = takeFailure('qrCodeClose');
        if (failure) return fail(res, failure);
        const qr = state.qrCodes.get(qrId);
        if (!qr) {
          return send(res, 404, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'The QR code id does not exist',
            },
          });
        }
        if (qr.status !== 'active') {
          return send(res, 400, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'The QR code is already closed',
            },
          });
        }
        qr.status = 'closed';
        qr.closed_at = Math.floor(Date.now() / 1000);
        qr.close_reason = 'on_demand';
        return send(res, 200, qr);
      }

      match = url.pathname.match(/^\/payments\/qr_codes\/([^/]+)$/);
      if (match && method === 'GET') {
        const qrId = decodeURIComponent(match[1]);
        state.qrCodeFetchRequests.push(qrId);
        const failure = takeFailure('qrCodeFetch');
        if (failure) return fail(res, failure);
        const qr = state.qrCodes.get(qrId);
        if (!qr) {
          return send(res, 404, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'The QR code id does not exist',
            },
          });
        }
        return send(res, 200, qr);
      }

      match = url.pathname.match(/^\/payments\/([^/]+)$/);
      if (match && method === 'GET') {
        const paymentId = decodeURIComponent(match[1]);
        state.paymentFetchRequests.push(paymentId);
        const failure = takeFailure('payment');
        if (failure) return fail(res, failure);
        const payment = state.payments.get(paymentId);
        if (!payment) {
          return send(res, 404, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'The payment id does not exist',
            },
          });
        }
        return send(res, 200, payment);
      }

      match = url.pathname.match(/^\/payments\/([^/]+)\/capture$/);
      if (match && method === 'POST') {
        const paymentId = decodeURIComponent(match[1]);
        const body = raw ? JSON.parse(raw) : {};
        state.captureRequests.push({ paymentId, ...body });
        const failure = takeFailure('capture');
        if (failure) return fail(res, failure);
        const payment = state.payments.get(paymentId);
        if (!payment) {
          return send(res, 404, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'The payment id does not exist',
            },
          });
        }
        if (payment.status === 'captured') {
          return send(res, 400, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'The payment has already been captured',
            },
          });
        }
        payment.status = 'captured';
        payment.captured = true;
        return send(res, 200, payment);
      }

      match = url.pathname.match(/^\/payments\/([^/]+)\/refund$/);
      if (match && method === 'POST') {
        const paymentId = decodeURIComponent(match[1]);
        const body = raw ? JSON.parse(raw) : {};
        const idempotencyKey = String(
          req.headers['x-refund-idempotency'] || '',
        );
        state.refundAttempts.push({
          paymentId,
          amount: body.amount,
          idempotencyKey,
        });
        const failure = takeFailure('refund');
        if (failure) return fail(res, failure);
        if (idempotencyKey.length < 10) {
          return send(res, 400, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'Invalid refund idempotency key',
            },
          });
        }
        const payment = state.payments.get(paymentId);
        if (!payment) {
          return send(res, 404, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'The payment id does not exist',
            },
          });
        }
        const existing = state.refundsByKey.get(idempotencyKey);
        if (existing) return send(res, 200, existing);
        const amount = Number(body.amount);
        if (!Number.isFinite(amount) || amount <= 0 || amount > payment.amount) {
          return send(res, 400, {
            error: {
              code: 'BAD_REQUEST_ERROR',
              description: 'Invalid refund amount',
            },
          });
        }
        const refund = {
          id: `rfnd_MOCK${String(state.nextRefund++).padStart(6, '0')}`,
          entity: 'refund',
          amount,
          currency: payment.currency,
          payment_id: paymentId,
          status: 'processed',
          created_at: Math.floor(Date.now() / 1000),
        };
        state.refundsByKey.set(idempotencyKey, refund);
        payment.amount_refunded = Number(payment.amount_refunded || 0) + amount;
        payment.refund_status = 'processed';
        return send(res, 200, refund);
      }

      send(res, 404, {
        error: {
          code: 'BAD_REQUEST_ERROR',
          description: `Unknown mock route ${method} ${url.pathname}`,
        },
      });
    } catch (error) {
      send(res, 500, {
        error: {
          code: 'SERVER_ERROR',
          description: String(error && error.message ? error.message : error),
        },
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  process.env.RAZORPAY_API_BASE_URL = baseUrl;

  function reset() {
    state.orders.clear();
    state.payments.clear();
    state.paymentLinks.clear();
    state.refundsByKey.clear();
    state.qrCodes.clear();
    state.qrPayments.clear();
    state.qrImages.clear();
    state.qrEnabled = false;
    state.orderRequests.length = 0;
    state.paymentFetchRequests.length = 0;
    state.paymentLinkRequests.length = 0;
    state.paymentLinkFetchRequests.length = 0;
    state.paymentLinkCancelRequests.length = 0;
    state.qrCodeRequests.length = 0;
    state.qrCodeFetchRequests.length = 0;
    state.qrCodePaymentsRequests.length = 0;
    state.qrCodeCloseRequests.length = 0;
    state.captureRequests.length = 0;
    state.refundAttempts.length = 0;
    for (const queue of Object.values(state.failureQueues)) queue.length = 0;
    state.orderTransforms.length = 0;
    state.qrCodeTransforms.length = 0;
    state.nextOrder = 1;
    state.nextPayment = 1;
    state.nextRefund = 1;
    state.nextPaymentLink = 1;
    state.nextQr = 1;
  }

  function issuePayment({ orderId, id, amount, status = 'captured', method = 'upi' }) {
    const order = state.orders.get(orderId);
    const paymentId =
      id ||
      `pay_MOCK${String(state.nextPayment++).padStart(6, '0')}`;
    const record = {
      id: paymentId,
      entity: 'payment',
      amount: amount !== undefined ? amount : order ? order.amount : 0,
      currency: order ? order.currency : 'INR',
      status,
      order_id: orderId,
      method,
      captured: status === 'captured',
      amount_refunded: 0,
      refund_status: null,
      created_at: Math.floor(Date.now() / 1000),
    };
    state.payments.set(paymentId, record);
    return record;
  }

  function payPaymentLink(linkId, options = {}) {
    const link = state.paymentLinks.get(linkId);
    if (!link) throw new Error(`Unknown mock payment link ${linkId}`);
    if (link.status === 'cancelled' || link.status === 'expired') {
      throw new Error(`Mock payment link ${linkId} is ${link.status}`);
    }
    const amount = options.amount !== undefined ? options.amount : link.amount;
    const now = Math.floor(Date.now() / 1000);
    let orderId = link.order_id;
    let order = orderId ? state.orders.get(orderId) : null;
    if (!order) {
      orderId =
        options.orderId ||
        `order_MOCKLINK${String(state.nextOrder++).padStart(4, '0')}`;
      order = {
        id: orderId,
        entity: 'order',
        amount,
        amount_paid: amount,
        amount_due: 0,
        currency: link.currency,
        receipt: link.reference_id,
        status: 'paid',
        attempts: 1,
        notes: link.notes || {},
        created_at: now,
        product_type: 'payment_link_v2',
      };
      state.orders.set(orderId, order);
    }
    const payment = issuePayment({
      orderId,
      id: options.id,
      amount,
      status: options.status || 'captured',
      method: options.method || 'upi',
    });
    payment.notes = link.notes || {};
    const linkPayment = {
      amount,
      created_at: now,
      method: payment.method,
      payment_id: payment.id,
      status: payment.status,
    };
    link.payments = Array.isArray(link.payments)
      ? link.payments.concat([linkPayment])
      : [linkPayment];
    link.amount_paid = Number(link.amount_paid || 0) + amount;
    link.status = 'paid';
    link.order_id = orderId;
    link.paid_at = now;
    return { link, order, payment };
  }

  function expirePaymentLink(linkId) {
    const link = state.paymentLinks.get(linkId);
    if (!link) throw new Error(`Unknown mock payment link ${linkId}`);
    if (link.status === 'created') {
      link.status = 'expired';
      link.expired_at = Math.floor(Date.now() / 1000);
    }
    return link;
  }

  // Seeds a legacy direct-UPI QR Code record in the mock provider state.
  // New app versions never request QR Codes; tests use this to cover the
  // settlement of QR records created by older clients.
  function seedQrCode({
    amountPaise,
    description = 'DormDost platform fee',
    name = 'DormDost',
    notes = {},
    closeBy,
  } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const id = `qr_MOCK${String(state.nextQr++).padStart(6, '0')}`;
    const qr = {
      id,
      entity: 'qr_code',
      created_at: now,
      name,
      usage: 'single_use',
      type: 'upi_qr',
      image_url: `${baseUrl}/mock-qr-image/${id}.png`,
      payment_amount: amountPaise,
      status: 'active',
      description,
      fixed_amount: true,
      payments_amount_received: 0,
      payments_count_received: 0,
      notes,
      customer_id: null,
      close_by: closeBy || now + 1800,
      closed_at: null,
      close_reason: null,
    };
    state.qrCodes.set(id, qr);
    return qr;
  }

  function payQrCode(qrId, options = {}) {
    const qr = state.qrCodes.get(qrId);
    if (!qr) throw new Error(`Unknown mock QR code ${qrId}`);
    if (qr.status !== 'active') {
      throw new Error(`Mock QR code ${qrId} is ${qr.status}`);
    }
    const amount =
      options.amount !== undefined ? options.amount : qr.payment_amount;
    const now = Math.floor(Date.now() / 1000);
    const payment = {
      id:
        options.id ||
        `pay_MOCKQR${String(state.nextPayment++).padStart(6, '0')}`,
      entity: 'payment',
      amount,
      currency: 'INR',
      status: 'captured',
      order_id: null,
      invoice_id: null,
      international: false,
      method: options.method || 'upi',
      amount_refunded: 0,
      refund_status: null,
      captured: true,
      description: 'QRv2 Payment',
      vpa: 'student@okhdfcbank',
      notes: qr.notes || {},
      created_at: now,
    };
    state.payments.set(payment.id, payment);
    const list = state.qrPayments.get(qrId) || [];
    list.push(payment);
    state.qrPayments.set(qrId, list);
    qr.payments_amount_received =
      Number(qr.payments_amount_received || 0) + amount;
    qr.payments_count_received =
      Number(qr.payments_count_received || 0) + 1;
    if (qr.usage === 'single_use') {
      qr.status = 'closed';
      qr.close_reason = 'paid';
      qr.closed_at = now;
    }
    return { qr, payment };
  }

  function expireQrCode(qrId) {
    const qr = state.qrCodes.get(qrId);
    if (!qr) throw new Error(`Unknown mock QR code ${qrId}`);
    if (qr.status === 'active') {
      qr.status = 'closed';
      qr.close_reason = 'time_expired';
      qr.closed_at = Math.floor(Date.now() / 1000);
    }
    return qr;
  }

  function signCheckout(orderId, paymentId) {
    return crypto
      .createHmac('sha256', keySecret)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');
  }

  function signWebhook(rawBody) {
    return crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');
  }

  function queueFailure(kind, failure = {}) {
    if (!state.failureQueues[kind]) {
      throw new Error(`Unknown mock failure kind: ${kind}`);
    }
    state.failureQueues[kind].push(failure);
  }

  function close() {
    return new Promise((resolve) => server.close(resolve));
  }

  return {
    state,
    keyId,
    keySecret,
    webhookSecret,
    baseUrl,
    reset,
    issuePayment,
    payPaymentLink,
    expirePaymentLink,
    seedQrCode,
    payQrCode,
    expireQrCode,
    signCheckout,
    signWebhook,
    queueFailure,
    close,
  };
}
