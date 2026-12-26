import * as functions from 'firebase-functions/v1';
import { callableHttps } from './appCheck';
import * as firestore from 'firebase-admin/firestore';
import * as crypto from 'crypto';

// Creates the default Firebase app before this module opens Firestore —
// see the comment in `./firebase.ts`.
import './firebase';

import {
  PLATFORM_FEE_PERCENTAGE,
  areNotificationsEnabled,
  isValidFeePercentage,
  platformFeeFor,
  resolveAgreedTermsFromData,
} from './platform';
import {
  ActivatableRequest,
  addBookingActivation,
  isActiveBookingStatus,
} from './bookings';
import {
  assertActiveAccount,
  assertLiveVerifiedPhone,
} from './accounts';
import {
  AWAITING_PAYMENT_STATUSES,
  canActAsRoomOwner,
  canBookAsStudent,
  hasValidBookingParties,
  isRequestExpiredUnpaid,
  paymentIsAwaitingSettlement,
} from './bookingAccess';
import {
  autoCloseRequestUpdates,
  notifyAutoClosedRequests,
} from './autoClose';
import {
  decideRoomBookingEligibility,
  isValidMonthlyRent,
  readRoomCapacityState,
  roomBookingRejectionMessage,
} from './roomValidation';
import { notify } from './notifications';
import {
  assertPairIsNotBlocked,
  pairIsEffectivelyBlocked,
  readPairBlockStateInTransaction,
} from './interactions';
import {
  RazorpayApiError,
  RazorpayNotConfiguredError,
  RazorpayOrder,
  RazorpayPayment,
  captureRazorpayPayment,
  createRazorpayOrder as createRazorpayOrderApi,
  fetchRazorpayPayment,
  readRazorpayCredentials,
  readRazorpayWebhookSecret,
  refundRazorpayPayment,
  verifyRazorpayCheckoutSignature,
  verifyRazorpayWebhookSignature,
} from './razorpay';

const db = firestore.getFirestore();

/**
 * Platform-fee payments through Razorpay.
 *
 * The server owns the money flow:
 *
 *  - `createRazorpayOrder` creates a Razorpay order from the fee terms stored
 *    on the join request. The client only opens Razorpay Checkout with the
 *    returned order id — it never chooses the amount, the currency or the
 *    payee.
 *  - `verifyRazorpayPayment` verifies the Checkout signature, fetches the
 *    payment from Razorpay, captures it if it was only authorised, and then
 *    activates the booking in one Firestore transaction.
 *  - `razorpayWebhook` verifies the webhook signature over the raw body and
 *    settles captured payments with the same transaction, so a booking is
 *    activated even if the app closed before calling verify (and a duplicate
 *    event is a no-op).
 *
 * There is no administrator verification step. A captured payment activates
 * the booking automatically; a captured payment which can no longer activate
 * a booking (the request was cancelled, auto-closed, the room was taken, …)
 * is refunded automatically through the Razorpay Refunds API.
 *
 * ### The cut is taken only once
 *
 * The platform fee belongs to the **first** payment of a booking. As soon as
 * it has been collected (`platformCutTaken === true`) every later payment
 * goes straight from the student to the room owner.
 *
 * Firestore rules additionally forbid the client from writing the payment
 * fields on a join request, so the client cannot skip the server flow.
 */

const PAYMENT_CURRENCY = 'INR';
const RAZORPAY_ORDERS_COLLECTION = 'razorpayOrders';
const PAYMENT_REFUNDS_COLLECTION = 'paymentRefunds';
const PAYMENT_WINDOW_CLOSED_MESSAGE =
  'This booking request was closed automatically because the platform fee was not paid within 24 hours.';

type FeePayer = 'student' | 'owner';

/**
 * Parses a numeric Firestore value without accepting `null` or an empty
 * string as zero. Money fields are integrity-sensitive: a missing value must
 * be rejected rather than silently treated as a waiver.
 */
function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Parses a commission percentage stored as a number or numeric string. */
function parseFeePercentage(value: unknown): number | null {
  if (typeof value === 'number') {
    return isValidFeePercentage(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    return isValidFeePercentage(numeric) ? numeric : null;
  }
  return null;
}

/** The normalized role stored in a user profile. */
function participantRole(snapshot: firestore.DocumentSnapshot): string {
  if (!snapshot.exists) return '';
  return String(snapshot.get('role') || '')
    .trim()
    .toLowerCase();
}

/**
 * Verifies the live phone of a student or owner participant.
 *
 * Administrators do not participate as tenants and remain exempt from the
 * phone requirement. An invalid role is left to the transaction-time
 * role/registration/activity checks, which fail closed.
 */
async function assertLiveParticipantPhone(
  uid: string,
  role: string,
): Promise<void> {
  if (role === 'student' || role === 'owner') {
    await assertLiveVerifiedPhone(uid);
  }
}

/**
 * Ensures that the participant still has the role which was checked against
 * live Firebase Auth before the transaction started.
 */
function assertParticipantRoleUnchanged(
  snapshot: firestore.DocumentSnapshot,
  expectedRole: string,
  message: string,
): void {
  if (participantRole(snapshot) !== expectedRole) {
    throw new functions.https.HttpsError('failed-precondition', message);
  }
}

/**
 * The rent the platform fee is calculated from.
 *
 * The **agreed** rent of the booking is the source of truth — the client
 * never gets a say in what the fee is based on. The request carries the rent
 * as it was when the request was made (`monthlyRentAtJoin`), and that
 * snapshot is what the owner was quoted and what the invoice is based on.
 */
function monthlyRentFromData(request: Record<string, any>): number {
  return isValidMonthlyRent(request.monthlyRentAtJoin)
    ? request.monthlyRentAtJoin
    : 0;
}

/**
 * Writes an in-app notification — unless the admin switched the
 * notifications off from Admin → Settings.
 *
 * The shared helper in `./notifications` also pushes the message to the
 * device; this wrapper only adds the admin's on/off switch.
 */
async function notifyUser(
  userId: string,
  title: string,
  body: string,
  type: string,
  data: Record<string, string> = {},
): Promise<void> {
  try {
    if (!(await areNotificationsEnabled())) {
      console.log('Notifications are disabled — skipping notification', type);
      return;
    }
  } catch (error) {
    console.error('Could not read the notification setting:', error);
  }
  await notify(userId, title, body, type, data);
}

/** A receipt which is unique for every Razorpay order create call. */
function buildReceipt(requestId: string): string {
  const compact = requestId.replace(/[^A-Za-z0-9]/g, '');
  const tail = compact.slice(-10) || 'booking';
  // Razorpay treats `receipt` as an idempotency key: a second order with the
  // same receipt is rejected. The random suffix keeps every call unique and
  // the whole value safely below the 40 character limit.
  return `ss_${tail}_${crypto.randomBytes(4).toString('hex')}`;
}

/** The deterministic idempotency key of the refund of one Razorpay payment. */
function refundIdempotencyKey(paymentId: string): string {
  const compact = paymentId.replace(/[^A-Za-z0-9_-]/g, '');
  let key = `ssrefund_${compact}`;
  while (key.length < 12) key += '_';
  return key;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message.slice(0, 300);
  return String(error).slice(0, 300);
}

// ---------------------------------------------------------------------------
// Order / payment context
// ---------------------------------------------------------------------------

interface InspectionInput {
  requestId: string;
  callerUid: string;
  expectedStudentId: string;
  expectedOwnerId: string;
  expectedPeerRole: string;
}

interface PayableContext {
  requestId: string;
  request: Record<string, any>;
  requestStatus: string;
  studentId: string;
  ownerId: string;
  roomId: string;
  monthlyRent: number;
  percentage: number;
  payer: FeePayer;
  amount: number;
  payerIsCaller: boolean;
  payment: Record<string, any> | null;
  paymentRef: firestore.DocumentReference;
  requestRef: firestore.DocumentReference;
  roomRef: firestore.DocumentReference;
  roomSnapshot: firestore.DocumentSnapshot;
  callerProfile: { name: string; email: string; contact: string };
  reusableOrder: { orderId: string; data: Record<string, any> } | null;
}

type PayableInspection =
  | { kind: 'already-settled' }
  | { kind: 'auto-closed'; request: Record<string, any> }
  | { kind: 'payable'; context: PayableContext };

function callerProfileFrom(snapshot: firestore.DocumentSnapshot): {
  name: string;
  email: string;
  contact: string;
} {
  if (!snapshot.exists) return { name: '', email: '', contact: '' };
  const data = snapshot.data() as Record<string, any>;
  return {
    name: typeof data.name === 'string' ? data.name.trim().slice(0, 120) : '',
    email: typeof data.email === 'string' ? data.email.trim().slice(0, 160) : '',
    contact:
      typeof data.phone === 'string' ? data.phone.trim().slice(0, 32) : '',
  };
}

/**
 * Reads and validates everything which makes a booking request payable.
 *
 * Transfers the reads through the caller's transaction, so the same state
 * snapshot is used for the decision and for the writes which follow. When
 * the request is past its 24-hour payment window and still unpaid, the
 * transaction schedules the automatic closure (the caller commits it) and
 * returns `auto-closed`.
 */
async function inspectPayableRequest(
  transaction: firestore.Transaction,
  input: InspectionInput,
  nowMs: number,
): Promise<PayableInspection> {
  const requestRef = db.collection('joinRequests').doc(input.requestId);
  const paymentRef = db.collection('payments').doc(input.requestId);

  const requestSnapshot = await transaction.get(requestRef);
  if (!requestSnapshot.exists) {
    throw new functions.https.HttpsError(
      'not-found',
      'That booking request no longer exists',
    );
  }

  const request = requestSnapshot.data() as Record<string, any>;
  const studentId = String(request.studentId || '').trim();
  const ownerId = String(request.ownerId || '').trim();
  const roomId = String(request.roomId || '').trim();

  if (!hasValidBookingParties(request) || !roomId) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'This request does not identify a valid booking.',
    );
  }

  const isStudent = studentId === input.callerUid;
  const isOwner = ownerId === input.callerUid;
  if (!isStudent && !isOwner) {
    throw new functions.https.HttpsError(
      'permission-denied',
      'This booking request belongs to somebody else',
    );
  }
  if (
    (input.expectedStudentId || input.expectedOwnerId) &&
    (studentId !== input.expectedStudentId || ownerId !== input.expectedOwnerId)
  ) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'The parties on this booking changed. Please try again.',
    );
  }

  const studentSnapshot = await transaction.get(
    db.collection('users').doc(studentId),
  );
  const ownerSnapshot = await transaction.get(
    db.collection('users').doc(ownerId),
  );
  assertParticipantRoleUnchanged(
    isStudent ? ownerSnapshot : studentSnapshot,
    input.expectedPeerRole,
    'The other party on this booking changed. Please try again.',
  );
  if (
    !canBookAsStudent({
      exists: studentSnapshot.exists,
      registrationCompleted: studentSnapshot.get('registrationCompleted'),
      isActive: studentSnapshot.get('isActive'),
      role: studentSnapshot.get('role'),
    })
  ) {
    throw new functions.https.HttpsError(
      'permission-denied',
      'The student can no longer pay for this booking.',
    );
  }
  if (
    !canActAsRoomOwner({
      exists: ownerSnapshot.exists,
      registrationCompleted: ownerSnapshot.get('registrationCompleted'),
      isActive: ownerSnapshot.get('isActive'),
      role: ownerSnapshot.get('role'),
    })
  ) {
    throw new functions.https.HttpsError(
      'permission-denied',
      'The room owner can no longer take payment for this booking.',
    );
  }

  // ---------------------------------------------------------------------
  // The cut has already been taken — this booking has been paid for once.
  // From now on everything goes straight from the student to the room
  // owner. This acknowledgement remains available even if the listing has
  // since been taken off the market.
  // ---------------------------------------------------------------------
  const advancePaymentStatus = String(request.advancePaymentStatus || '').trim();
  if (
    request.platformCutTaken === true ||
    request.advancePaid === true ||
    advancePaymentStatus === 'verified'
  ) {
    return { kind: 'already-settled' };
  }

  const paymentSnapshot = await transaction.get(paymentRef);
  const payment = paymentSnapshot.exists
    ? (paymentSnapshot.data() as Record<string, any>)
    : null;
  if (payment && String(payment.status || '').trim() === 'verified') {
    return { kind: 'already-settled' };
  }

  const status = String(request.status || '');
  if (status === 'autoClosed') {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'This booking request was closed automatically',
    );
  }

  // An unpaid request whose 24-hour payment window passed is closed here
  // instead of handing out a fresh payment order. The closure is committed
  // first; the error is thrown after the transaction.
  if (
    isRequestExpiredUnpaid(request, nowMs) &&
    !paymentIsAwaitingSettlement(payment)
  ) {
    transaction.update(requestRef, autoCloseRequestUpdates('timeout'));
    return { kind: 'auto-closed', request: { ...request, requestId: input.requestId } };
  }

  if (status !== 'studentConfirmed') {
    throw new functions.https.HttpsError(
      'failed-precondition',
      status === 'cancelled'
        ? 'This booking was cancelled'
        : status === 'rejected'
          ? 'This booking request was declined'
          : 'The student has to confirm the request before you can pay',
    );
  }

  const blockState = await readPairBlockStateInTransaction(
    transaction,
    studentId,
    ownerId,
  );
  assertPairIsNotBlocked(blockState);

  const roomRef = db.collection('rooms').doc(roomId);
  const roomSnapshot = await transaction.get(roomRef);
  if (!roomSnapshot.exists) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'That room no longer exists',
    );
  }
  const room = roomSnapshot.data() as Record<string, any>;
  const eligibility = decideRoomBookingEligibility(room, ownerId);
  if (!eligibility.allowed) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      roomBookingRejectionMessage(eligibility.reason),
    );
  }

  const monthlyRent = monthlyRentFromData(request);
  if (!monthlyRent) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'The agreed rent for this request is not valid',
    );
  }

  // The amount is derived from the rent that was agreed when the request
  // was made — never from the current room rent or from client input.
  const snapshotPercentage = request.commissionPercentageAtJoin;
  const snapshotPayer = String(request.platformFeePayer || '');
  const needsSettings =
    !isValidFeePercentage(snapshotPercentage) ||
    (snapshotPayer !== 'student' && snapshotPayer !== 'owner');
  const settingsSnapshot = needsSettings
    ? await transaction.get(db.collection('settings').doc('platform'))
    : null;
  const { percentage, payer } = resolveAgreedTermsFromData(
    request,
    settingsSnapshot
      ? (settingsSnapshot.data() as Record<string, any> | undefined)
      : undefined,
  );
  const amount = platformFeeFor(monthlyRent, percentage);

  const payerIsCaller = payer === 'owner' ? isOwner : isStudent;

  // A pending (or failed) order can be reused for a retry. The same order
  // supports multiple payment attempts, so the payer does not need a fresh
  // order after a failed card/UPI attempt.
  let reusableOrder: { orderId: string; data: Record<string, any> } | null = null;
  const existingOrderId = String(payment?.razorpayOrderId || '').trim();
  const existingStatus = String(payment?.status || '').trim();
  if (
    payerIsCaller &&
    percentage > 0 &&
    existingOrderId &&
    (existingStatus === 'pending' || existingStatus === 'failed')
  ) {
    const orderSnapshot = await transaction.get(
      db.collection(RAZORPAY_ORDERS_COLLECTION).doc(existingOrderId),
    );
    if (orderSnapshot.exists) {
      const orderData = orderSnapshot.data() as Record<string, any>;
      if (
        String(orderData.requestId || '') === input.requestId &&
        String(orderData.currency || '').toUpperCase() === PAYMENT_CURRENCY &&
        Number(orderData.amountPaise) === amount * 100 &&
        Number(orderData.feePercentage) === percentage &&
        String(orderData.payer || '') === payer
      ) {
        reusableOrder = { orderId: existingOrderId, data: orderData };
      }
    }
  }

  return {
    kind: 'payable',
    context: {
      requestId: input.requestId,
      request,
      requestStatus: status,
      studentId,
      ownerId,
      roomId,
      monthlyRent,
      percentage,
      payer,
      amount,
      payerIsCaller,
      payment,
      paymentRef,
      requestRef,
      roomRef,
      roomSnapshot,
      callerProfile: callerProfileFrom(isStudent ? studentSnapshot : ownerSnapshot),
      reusableOrder,
    },
  };
}

// ---------------------------------------------------------------------------
// Waived fee activation (percentage === 0)
// ---------------------------------------------------------------------------

/**
 * Activates a booking whose platform fee is waived (commission 0).
 *
 * No money changes hands and no Razorpay order exists: the booking is
 * activated immediately with the same activation path a paid booking uses.
 * Must be called inside the caller's transaction, after all reads of the
 * inspection have completed and before any write.
 */
async function activateWaivedBooking(
  transaction: firestore.Transaction,
  ctx: PayableContext,
): Promise<{ autoClosedRequests: Record<string, any>[] }> {
  const roomData = ctx.roomSnapshot.data() as Record<string, any>;
  const eligibility = decideRoomBookingEligibility(roomData, ctx.ownerId);
  if (!eligibility.allowed) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      roomBookingRejectionMessage(eligibility.reason),
    );
  }
  const capacity = readRoomCapacityState(roomData);
  if (!capacity) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'That room has an invalid capacity or occupancy',
    );
  }
  if (capacity.currentOccupancy >= capacity.capacity) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'That room is full — every slot is taken',
    );
  }

  // If this activation takes the last free slot of the room, every other
  // accepted request for the same room can no longer be honoured. They are
  // read here (before any write happens) and closed in this transaction.
  let otherAcceptedRequests: firestore.QueryDocumentSnapshot[] = [];
  if (capacity.currentOccupancy + 1 >= capacity.capacity) {
    const acceptedSnapshot = await transaction.get(
      db
        .collection('joinRequests')
        .where('roomId', '==', ctx.roomId)
        .where('status', 'in', AWAITING_PAYMENT_STATUSES)
        .orderBy('createdAt', 'desc'),
    );
    otherAcceptedRequests = acceptedSnapshot.docs.filter(
      (doc) => doc.id !== ctx.requestId,
    );
  }

  const invoiceRef = db
    .collection('commissionInvoices')
    .doc(`INV-${ctx.requestId}`);
  const invoiceSnapshot = await transaction.get(invoiceRef);

  const activation = await addBookingActivation(
    transaction,
    {
      ...(ctx.request as ActivatableRequest),
      requestId: ctx.requestId,
      status: ctx.requestStatus,
    },
    {
      commissionPercentage: 0,
      platformCutTaken: true,
      // A waived fee is a real booking, but no money changed hands.
      advancePaid: false,
      advancePaymentStatus: 'verified',
      advanceAmount: 0,
      advancePaymentReference: null,
      advancePaymentMethod: 'waived',
      advanceUpiTransactionId: null,
    },
    ctx.roomSnapshot,
    invoiceSnapshot,
  );
  if (activation.roomFull) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'That room is full — every slot is taken',
    );
  }

  const autoClosedRequests: Record<string, any>[] = [];
  for (const otherDoc of otherAcceptedRequests) {
    transaction.update(otherDoc.ref, autoCloseRequestUpdates('roomTaken'));
    autoClosedRequests.push({
      ...(otherDoc.data() as Record<string, any>),
      requestId: String(otherDoc.get('requestId') || otherDoc.id),
    });
  }

  transaction.set(
    ctx.paymentRef,
    {
      requestId: ctx.requestId,
      studentId: ctx.studentId,
      ownerId: ctx.ownerId,
      roomId: ctx.roomId,
      amount: 0,
      feePercentage: 0,
      payer: ctx.payer,
      currency: PAYMENT_CURRENCY,
      method: 'waived',
      feeWaived: true,
      reference: 'waived',
      payeeVpa: null,
      status: 'verified',
      razorpayOrderId: null,
      razorpayPaymentId: null,
      providerMethod: null,
      verifiedAt: firestore.FieldValue.serverTimestamp(),
      verifiedBy: 'system',
      verifiedByUid: null,
      paidAt: null,
      note: null,
      lastFailure: null,
      refundId: null,
      refundStatus: null,
      refundReason: null,
      refundedAt: null,
      updatedAt: firestore.FieldValue.serverTimestamp(),
    },
    { merge: true },
  );

  return { autoClosedRequests };
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

async function notifyBookingConfirmed(
  request: { requestId: string; studentId: string; ownerId: string; roomId: string },
  amount: number,
  waived: boolean,
): Promise<void> {
  const data = {
    requestId: request.requestId,
    roomId: request.roomId,
    amount: String(amount),
  };
  await Promise.all([
    notifyUser(
      request.studentId,
      'Booking confirmed',
      waived
        ? 'No platform fee was due for this booking — it is confirmed. The rent is settled directly with the owner.'
        : `Your payment of ₹${amount} was received and your booking is confirmed. The rent is settled directly with the owner.`,
      'invoicePaid',
      data,
    ),
    notifyUser(
      request.ownerId,
      'Booking confirmed',
      waived
        ? 'The student\'s booking is confirmed — no platform fee was due. The rent is settled directly with the student.'
        : `The platform fee of ₹${amount} for request ${request.requestId} was received. The booking is confirmed — the rent is settled directly with the student.`,
      'invoicePaid',
      data,
    ),
  ]);
}

async function notifyRefunded(
  request: { requestId: string; studentId: string; ownerId: string; roomId: string },
  amount: number,
  processed: boolean,
): Promise<void> {
  const body = processed
    ? `A payment of ₹${amount} for request ${request.requestId} could not be applied to a booking, so it has been refunded to the original payment method.`
    : `A payment of ₹${amount} for request ${request.requestId} could not be applied to a booking. The refund is being processed and will reach the original payment method within 5–7 business days.`;
  const data = {
    requestId: request.requestId,
    roomId: request.roomId,
    amount: String(amount),
  };
  await Promise.all([
    notifyUser(request.studentId, 'Payment refunded', body, 'invoicePaid', data),
    notifyUser(request.ownerId, 'Payment refunded', body, 'invoicePaid', data),
  ]);
}

// ---------------------------------------------------------------------------
// Refund processing
// ---------------------------------------------------------------------------

/**
 * Sends the actual refund for a pending refund record, if it has not been
 * sent yet. Safe to call repeatedly: the refund record carries a stable
 * idempotency key which Razorpay uses to deduplicate the request.
 */
async function processRazorpayRefund(
  paymentId: string,
): Promise<{ state: string; refundId: string | null }> {
  const refundRef = db.collection(PAYMENT_REFUNDS_COLLECTION).doc(paymentId);
  let snapshot: firestore.DocumentSnapshot;
  try {
    snapshot = await refundRef.get();
  } catch (error) {
    console.error('Could not read the refund record:', error);
    return { state: 'pending', refundId: null };
  }
  if (!snapshot.exists) return { state: 'missing', refundId: null };

  const refund = snapshot.data() as Record<string, any>;
  const state = String(refund.state || 'pending');
  const existingRefundId = refund.refundId ? String(refund.refundId) : null;
  if (state === 'processed' && existingRefundId) {
    return { state: 'processed', refundId: existingRefundId };
  }

  const amountPaise = Number(refund.amountPaise);
  const idempotencyKey = String(refund.idempotencyKey || '');
  if (!Number.isFinite(amountPaise) || amountPaise <= 0 || idempotencyKey.length < 10) {
    console.error('Refund record is not valid for', paymentId);
    return { state, refundId: existingRefundId };
  }

  try {
    const result = await refundRazorpayPayment({
      paymentId,
      amountPaise,
      idempotencyKey,
    });
    const refundId = String(result?.id || existingRefundId || '');
    await refundRef.set(
      {
        state: 'processed',
        refundId: refundId || null,
        status: String(result?.status || 'processed'),
        processedAt: firestore.FieldValue.serverTimestamp(),
        lastError: null,
        updatedAt: firestore.FieldValue.serverTimestamp(),
      },
      { merge: true },
    );

    const requestId = String(refund.requestId || '').trim();
    if (requestId) {
      const paymentRef = db.collection('payments').doc(requestId);
      await db.runTransaction(async (transaction) => {
        const paymentSnapshot = await transaction.get(paymentRef);
        if (!paymentSnapshot.exists) return;
        const payment = paymentSnapshot.data() as Record<string, any>;
        if (String(payment.razorpayPaymentId || '') !== paymentId) return;
        transaction.set(
          paymentRef,
          {
            status: 'refunded',
            refundStatus: 'processed',
            refundId: refundId || null,
            updatedAt: firestore.FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      });
    }

    return { state: 'processed', refundId: refundId || null };
  } catch (error) {
    console.error('Razorpay refund failed for', paymentId, error);
    try {
      await refundRef.set(
        {
          state: 'pending',
          lastError: errorMessage(error),
          updatedAt: firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    } catch (writeError) {
      console.error('Could not record the refund failure:', writeError);
    }
    return { state: 'pending', refundId: existingRefundId };
  }
}

// ---------------------------------------------------------------------------
// Shared settlement of a captured payment
// ---------------------------------------------------------------------------

type SettlementResult =
  | {
      kind: 'settled';
      requestId: string;
      studentId: string;
      ownerId: string;
      roomId: string;
      amount: number;
      autoClosedRequests: Record<string, any>[];
    }
  | { kind: 'already-settled'; requestId: string; amount: number }
  | {
      kind: 'refund';
      requestId: string;
      studentId: string;
      ownerId: string;
      roomId: string;
      amount: number;
      amountPaise: number;
      currency: string;
      reason: string;
      refundState: string;
      refundId: string | null;
      newRefund?: boolean;
    };

interface SettleCapturedInput {
  paymentId: string;
  orderId: string;
  amountPaise: number;
  currency: string;
  source: 'checkout' | 'webhook';
  actorUid?: string;
  providerMethod?: string;
}

type SettlementTransactionResult =
  | {
      kind: 'settled';
      requestId: string;
      studentId: string;
      ownerId: string;
      roomId: string;
      amount: number;
      autoClosedRequests: Record<string, any>[];
    }
  | { kind: 'already-settled'; requestId: string; amount: number }
  | {
      kind: 'refund';
      requestId: string;
      studentId: string;
      ownerId: string;
      roomId: string;
      amount: number;
      amountPaise: number;
      currency: string;
      reason: string;
      refundState: string;
      refundId: string | null;
      newRefund?: boolean;
    };

/**
 * Settles one captured Razorpay payment.
 *
 * The transaction activates the booking if the request is still payable;
 * otherwise it records a refund (idempotently, keyed by the Razorpay payment
 * id) and the refund is sent right after the transaction commits. The same
 * function is used by the checkout verification callable and by the webhook,
 * so both paths are idempotent against each other.
 */
async function settleCapturedPayment(
  input: SettleCapturedInput,
): Promise<SettlementResult> {
  const txResult = await db.runTransaction<SettlementTransactionResult>(
    async (transaction) => {
      const orderRef = db
        .collection(RAZORPAY_ORDERS_COLLECTION)
        .doc(input.orderId);
      const orderSnapshot = await transaction.get(orderRef);
      const order = orderSnapshot.exists
        ? (orderSnapshot.data() as Record<string, any>)
        : null;
      let requestId = String(order?.requestId || '').trim();

      const capturedPaise =
        Number.isFinite(input.amountPaise) && input.amountPaise > 0
          ? Math.round(input.amountPaise)
          : 0;
      const currency = String(input.currency || PAYMENT_CURRENCY).toUpperCase();

      // Only used before any write has happened. Firestore transactions
      // require every read to be issued before the first write, so all
      // snapshots are read first and the writes happen at the end.
      const refundResult = async (params: {
        reason: string;
        requestId: string;
        studentId: string;
        ownerId: string;
        roomId: string;
        amount: number;
      }): Promise<SettlementTransactionResult> => {
        const refundRef = db
          .collection(PAYMENT_REFUNDS_COLLECTION)
          .doc(input.paymentId);
        const refundSnapshot = await transaction.get(refundRef);
        const existing = refundSnapshot.exists
          ? (refundSnapshot.data() as Record<string, any>)
          : null;

        // Reflect the refund on the request's payment record only when the
        // record belongs to this order / payment and is not already a
        // different verified payment. Both snapshots are read before any
        // write below.
        const paymentRef = params.requestId
          ? db.collection('payments').doc(params.requestId)
          : null;
        const requestRef = params.requestId
          ? db.collection('joinRequests').doc(params.requestId)
          : null;
        const paymentSnapshot = paymentRef
          ? await transaction.get(paymentRef)
          : null;
        const requestSnapshot = requestRef
          ? await transaction.get(requestRef)
          : null;

        const newRefund = !existing;
        if (newRefund) {
          transaction.create(refundRef, {
            paymentId: input.paymentId,
            orderId: input.orderId,
            requestId: params.requestId,
            studentId: params.studentId,
            ownerId: params.ownerId,
            roomId: params.roomId,
            amountPaise: capturedPaise,
            amount: params.amount,
            currency,
            idempotencyKey: refundIdempotencyKey(input.paymentId),
            state: 'pending',
            reason: params.reason,
            source: input.source,
            createdAt: firestore.FieldValue.serverTimestamp(),
            updatedAt: firestore.FieldValue.serverTimestamp(),
          });
        }

        const processed =
          existing && String(existing.state || '') === 'processed';

        if (paymentRef && paymentSnapshot && paymentSnapshot.exists) {
          const payment = paymentSnapshot.data() as Record<string, any>;
          const paymentStatus = String(payment.status || '');
          const paymentOrderId = String(payment.razorpayOrderId || '');
          const paymentPaidId = String(payment.razorpayPaymentId || '');
          const isSamePayment =
            paymentPaidId && paymentPaidId === input.paymentId;
          const isThisOrder =
            paymentOrderId === input.orderId || !!isSamePayment;
          if (isThisOrder && paymentStatus !== 'verified') {
            transaction.set(
              paymentRef,
              {
                razorpayOrderId: input.orderId,
                razorpayPaymentId: input.paymentId,
                status: 'refunded',
                refundStatus: processed ? 'processed' : 'pending',
                refundId: existing?.refundId || null,
                refundReason: params.reason,
                refundRequestedAt: firestore.FieldValue.serverTimestamp(),
                updatedAt: firestore.FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          }
        }

        if (requestRef && requestSnapshot && requestSnapshot.exists) {
          const request = requestSnapshot.data() as Record<string, any>;
          const status = String(request.status || '').trim();
          const alreadyPaid =
            isActiveBookingStatus(status) ||
            request.advancePaid === true ||
            request.platformCutTaken === true ||
            String(request.advancePaymentStatus || '').trim() === 'verified';
          if (!alreadyPaid) {
            transaction.set(
              requestRef,
              {
                advancePaymentStatus: 'refunded',
                updatedAt: firestore.FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          }
        }

        const state = existing
          ? String(existing.state || 'pending')
          : 'pending';
        const refundId = existing?.refundId
          ? String(existing.refundId)
          : null;
        return {
          kind: 'refund',
          requestId: params.requestId,
          studentId: params.studentId,
          ownerId: params.ownerId,
          roomId: params.roomId,
          amount: params.amount,
          amountPaise: capturedPaise,
          currency,
          reason: params.reason,
          refundState: state,
          refundId,
          newRefund,
        };
      };

      if (!order || !requestId) {
        return refundResult({
          reason: 'unknown_order',
          requestId,
          studentId: '',
          ownerId: '',
          roomId: '',
          amount: 0,
        });
      }

      const orderAmountPaise = Number(order.amountPaise);
      const orderCurrency = String(order.currency || PAYMENT_CURRENCY).toUpperCase();
      if (
        capturedPaise <= 0 ||
        capturedPaise !== orderAmountPaise ||
        currency !== orderCurrency ||
        orderCurrency !== PAYMENT_CURRENCY
      ) {
        return refundResult({
          reason: 'amount_mismatch',
          requestId,
          studentId: '',
          ownerId: '',
          roomId: '',
          amount: 0,
        });
      }

      const requestRef = db.collection('joinRequests').doc(requestId);
      const paymentRef = db.collection('payments').doc(requestId);
      const [requestSnapshot, paymentSnapshot] = await transaction.getAll(
        requestRef,
        paymentRef,
      );
      if (!requestSnapshot.exists) {
        return refundResult({
          reason: 'request_missing',
          requestId,
          studentId: String(order.studentId || ''),
          ownerId: String(order.ownerId || ''),
          roomId: String(order.roomId || ''),
          amount: 0,
        });
      }

      const request = requestSnapshot.data() as Record<string, any>;
      const payment = paymentSnapshot.exists
        ? (paymentSnapshot.data() as Record<string, any>)
        : null;
      const studentId = String(request.studentId || '').trim();
      const ownerId = String(request.ownerId || '').trim();
      const roomId = String(request.roomId || '').trim();
      const requestStatus = String(request.status || '');
      const orderAmount = Math.round(orderAmountPaise / 100);

      // Already settled by this very payment → idempotent success.
      if (payment && String(payment.status || '') === 'verified') {
        if (String(payment.razorpayPaymentId || '') === input.paymentId) {
          return {
            kind: 'already-settled',
            requestId,
            amount: Number(payment.amount ?? orderAmount),
          };
        }
        return refundResult({
          reason: 'duplicate_payment',
          requestId,
          studentId,
          ownerId,
          roomId,
          amount: orderAmount,
        });
      }

      // The booking is already active / paid for by another flow.
      if (
        isActiveBookingStatus(requestStatus) ||
        request.platformCutTaken === true ||
        request.advancePaid === true ||
        String(request.advancePaymentStatus || '').trim() === 'verified'
      ) {
        return refundResult({
          reason: 'already_settled',
          requestId,
          studentId,
          ownerId,
          roomId,
          amount: orderAmount,
        });
      }

      if (requestStatus !== 'studentConfirmed') {
        return refundResult({
          reason: 'booking_not_payable',
          requestId,
          studentId,
          ownerId,
          roomId,
          amount: orderAmount,
        });
      }

      if (
        !hasValidBookingParties(request) ||
        !roomId ||
        String(order.studentId || '') !== studentId ||
        String(order.ownerId || '') !== ownerId ||
        String(order.roomId || '') !== roomId
      ) {
        return refundResult({
          reason: 'booking_mismatch',
          requestId,
          studentId,
          ownerId,
          roomId,
          amount: orderAmount,
        });
      }

      // The payment record attached to the request must belong to the same
      // booking when it carries party identities.
      if (payment) {
        const storedRequestId = String(payment.requestId || '').trim();
        const storedStudentId = String(payment.studentId || '').trim();
        const storedOwnerId = String(payment.ownerId || '').trim();
        const storedRoomId = String(payment.roomId || '').trim();
        if (
          (storedRequestId && storedRequestId !== requestId) ||
          (storedStudentId && storedStudentId !== studentId) ||
          (storedOwnerId && storedOwnerId !== ownerId) ||
          (storedRoomId && storedRoomId !== roomId)
        ) {
          return refundResult({
            reason: 'booking_mismatch',
            requestId,
            studentId,
            ownerId,
            roomId,
            amount: orderAmount,
          });
        }
      }

      // Resolve the agreed commission percentage. The request snapshot is
      // authoritative; the order's snapshot is the fallback for legacy
      // requests; the live setting is only read when both are missing.
      let percentage: number | null =
        parseFeePercentage(request.commissionPercentageAtJoin) ??
        parseFeePercentage(order.feePercentage);
      if (percentage === null) {
        const settingsSnapshot = await transaction.get(
          db.collection('settings').doc('platform'),
        );
        percentage =
          parseFeePercentage(settingsSnapshot.get('commissionPercentage')) ??
          PLATFORM_FEE_PERCENTAGE;
      }

      const monthlyRent = monthlyRentFromData(request);
      let expectedAmount = 0;
      let validTerms = false;
      if (percentage > 0 && monthlyRent > 0) {
        try {
          expectedAmount = platformFeeFor(monthlyRent, percentage);
          validTerms = expectedAmount > 0;
        } catch (_) {
          validTerms = false;
        }
      }
      if (!validTerms || orderAmountPaise !== expectedAmount * 100) {
        return refundResult({
          reason: 'terms_mismatch',
          requestId,
          studentId,
          ownerId,
          roomId,
          amount: orderAmount,
        });
      }

      const studentSnapshot = await transaction.get(
        db.collection('users').doc(studentId),
      );
      const ownerSnapshot = await transaction.get(
        db.collection('users').doc(ownerId),
      );
      if (
        !canBookAsStudent({
          exists: studentSnapshot.exists,
          registrationCompleted: studentSnapshot.get('registrationCompleted'),
          isActive: studentSnapshot.get('isActive'),
          role: studentSnapshot.get('role'),
        }) ||
        !canActAsRoomOwner({
          exists: ownerSnapshot.exists,
          registrationCompleted: ownerSnapshot.get('registrationCompleted'),
          isActive: ownerSnapshot.get('isActive'),
          role: ownerSnapshot.get('role'),
        })
      ) {
        return refundResult({
          reason: 'account_inactive',
          requestId,
          studentId,
          ownerId,
          roomId,
          amount: expectedAmount,
        });
      }

      const blockState = await readPairBlockStateInTransaction(
        transaction,
        studentId,
        ownerId,
      );
      if (pairIsEffectivelyBlocked(blockState)) {
        return refundResult({
          reason: 'blocked',
          requestId,
          studentId,
          ownerId,
          roomId,
          amount: expectedAmount,
        });
      }

      const roomSnapshot = await transaction.get(
        db.collection('rooms').doc(roomId),
      );
      if (!roomSnapshot.exists) {
        return refundResult({
          reason: 'room_missing',
          requestId,
          studentId,
          ownerId,
          roomId,
          amount: expectedAmount,
        });
      }
      const room = roomSnapshot.data() as Record<string, any>;
      const eligibility = decideRoomBookingEligibility(room, ownerId);
      if (!eligibility.allowed) {
        return refundResult({
          reason: 'room_unavailable',
          requestId,
          studentId,
          ownerId,
          roomId,
          amount: expectedAmount,
        });
      }

      // If this activation takes the last free slot of the room, every
      // other accepted request for the same room can no longer be honoured.
      let otherAcceptedRequests: firestore.QueryDocumentSnapshot[] = [];
      if (
        eligibility.capacity.currentOccupancy + 1 >=
        eligibility.capacity.capacity
      ) {
        const acceptedSnapshot = await transaction.get(
          db
            .collection('joinRequests')
            .where('roomId', '==', roomId)
            .where('status', 'in', AWAITING_PAYMENT_STATUSES)
            .orderBy('createdAt', 'desc'),
        );
        otherAcceptedRequests = acceptedSnapshot.docs.filter(
          (doc) => doc.id !== requestId,
        );
      }

      const invoiceRef = db
        .collection('commissionInvoices')
        .doc(`INV-${requestId}`);
      const invoiceSnapshot = await transaction.get(invoiceRef);

      // -----------------------------------------------------------------
      // Any check above may decide to refund. Everything below is the
      // actual activation, so no more reads happen from here on.
      // -----------------------------------------------------------------
      const activation = await addBookingActivation(
        transaction,
        {
          ...(request as ActivatableRequest),
          requestId,
          status: requestStatus,
        },
        {
          commissionPercentage: percentage,
          platformCutTaken: true,
          advancePaid: true,
          advancePaymentStatus: 'verified',
          advanceAmount: expectedAmount,
          advancePaymentReference: input.paymentId,
          advancePaymentMethod: 'razorpay',
          advanceUpiTransactionId: null,
          paidAt: firestore.FieldValue.serverTimestamp(),
        },
        roomSnapshot,
        invoiceSnapshot,
      );
      if (activation.roomFull) {
        throw new functions.https.HttpsError(
          'failed-precondition',
          'That room is full — every slot is taken',
        );
      }

      const autoClosedRequests: Record<string, any>[] = [];
      for (const otherDoc of otherAcceptedRequests) {
        transaction.update(otherDoc.ref, autoCloseRequestUpdates('roomTaken'));
        autoClosedRequests.push({
          ...(otherDoc.data() as Record<string, any>),
          requestId: String(otherDoc.get('requestId') || otherDoc.id),
        });
      }

      transaction.set(
        paymentRef,
        {
          requestId,
          studentId,
          ownerId,
          roomId,
          amount: expectedAmount,
          feePercentage: percentage,
          payer: String(order.payer || request.platformFeePayer || ''),
          currency: PAYMENT_CURRENCY,
          method: 'razorpay',
          providerMethod: input.providerMethod || null,
          feeWaived: false,
          status: 'verified',
          razorpayOrderId: input.orderId,
          razorpayPaymentId: input.paymentId,
          verifiedAt: firestore.FieldValue.serverTimestamp(),
          verifiedBy: input.source === 'checkout' ? 'razorpay' : 'razorpay_webhook',
          verifiedByUid: input.actorUid || null,
          paidAt: firestore.FieldValue.serverTimestamp(),
          note: null,
          lastFailure: null,
          refundId: null,
          refundStatus: null,
          refundReason: null,
          refundedAt: null,
          updatedAt: firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      );

      transaction.set(
        orderRef,
        {
          status: 'paid',
          razorpayPaymentId: input.paymentId,
          paidAt: firestore.FieldValue.serverTimestamp(),
          updatedAt: firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      );

      return {
        kind: 'settled',
        requestId,
        studentId,
        ownerId,
        roomId,
        amount: expectedAmount,
        autoClosedRequests,
      };
    },
  );

  if (txResult.kind === 'settled') {
    if (txResult.autoClosedRequests.length > 0) {
      await notifyAutoClosedRequests(txResult.autoClosedRequests, 'roomTaken');
    }
    await notifyBookingConfirmed(txResult, txResult.amount, false);
    return txResult;
  }

  if (txResult.kind === 'already-settled') {
    return txResult;
  }

  // A refund was recorded in the transaction. Send it now (unless it was
  // already sent) and reflect the final state.
  const processed = await processRazorpayRefund(input.paymentId);
  const refundState = processed.state === 'missing' ? txResult.refundState : processed.state;
  const refundId = processed.refundId || txResult.refundId;
  const amount =
    txResult.amount > 0
      ? txResult.amount
      : Math.round(txResult.amountPaise / 100);
  if (
    txResult.newRefund !== false &&
    txResult.requestId &&
    (txResult.studentId || txResult.ownerId)
  ) {
    await notifyRefunded(
      {
        requestId: txResult.requestId,
        studentId: txResult.studentId,
        ownerId: txResult.ownerId,
        roomId: txResult.roomId,
      },
      amount,
      refundState === 'processed',
    );
  }
  return {
    ...txResult,
    amount,
    refundState,
    refundId,
  };
}

// ---------------------------------------------------------------------------
// createRazorpayOrder
// ---------------------------------------------------------------------------

type OrderPlan =
  | { kind: 'already-settled' }
  | { kind: 'auto-closed'; request: Record<string, any> }
  | {
      kind: 'waived';
      context: PayableContext;
      autoClosedRequests: Record<string, any>[];
    }
  | { kind: 'not-payer'; context: PayableContext }
  | { kind: 'reused'; orderId: string; context: PayableContext }
  | { kind: 'create'; context: PayableContext };

function alreadySettledResponse() {
  return {
    alreadySettled: true,
    feeWaived: false,
    youPay: false,
    settled: true,
    bookingConfirmed: true,
    studentPays: false,
    payer: 'none',
    amount: 0,
    feePercentage: 0,
    currency: PAYMENT_CURRENCY,
    message:
      'The platform fee for this booking has already been paid. The rent ' +
      'is settled directly with the room owner.',
  };
}

function notPayerResponse(ctx: PayableContext) {
  return {
    alreadySettled: false,
    feeWaived: false,
    youPay: false,
    settled: false,
    bookingConfirmed: false,
    studentPays: ctx.payer === 'student',
    payer: ctx.payer,
    amount: ctx.amount,
    feePercentage: ctx.percentage,
    currency: PAYMENT_CURRENCY,
    message:
      ctx.payer === 'owner'
        ? `The ${ctx.percentage}% StayServe platform fee ` +
          `(₹${ctx.amount}) is paid by the room owner. You only pay the rent ` +
          'directly with the owner.'
        : `The ${ctx.percentage}% StayServe platform fee ` +
          `(₹${ctx.amount}) is paid by the student. You only pay the rent ` +
          'directly with the student.',
  };
}

function waivedResponse(ctx: PayableContext) {
  return {
    alreadySettled: false,
    feeWaived: true,
    youPay: false,
    settled: true,
    bookingConfirmed: true,
    studentPays: ctx.payer === 'student',
    payer: ctx.payer,
    amount: 0,
    feePercentage: 0,
    currency: PAYMENT_CURRENCY,
    message: 'No platform fee is due for this booking. Your booking is confirmed.',
  };
}

function checkoutSessionResponse(
  orderId: string,
  keyId: string,
  ctx: PayableContext,
) {
  return {
    alreadySettled: false,
    feeWaived: false,
    youPay: true,
    settled: false,
    bookingConfirmed: false,
    studentPays: ctx.payer === 'student',
    payer: ctx.payer,
    amount: ctx.amount,
    feePercentage: ctx.percentage,
    currency: PAYMENT_CURRENCY,
    keyId,
    razorpayOrderId: orderId,
    amountPaise: ctx.amount * 100,
    name: 'StayServe',
    description: `StayServe platform fee (${ctx.percentage}% of rent)`,
    prefill: {
      name: ctx.callerProfile.name,
      email: ctx.callerProfile.email,
      contact: ctx.callerProfile.contact,
    },
    notes: { requestId: ctx.requestId },
    message: '',
  };
}

/**
 * Creates (or reuses) the Razorpay order for the platform fee of a booking.
 *
 * Only a participant of the booking may ask for it, and only while the
 * booking is waiting for the platform fee (`studentConfirmed`). The amount
 * and the payer come from the terms stored on the join request — never from
 * the client.
 *
 * A fee-waived booking (0% commission) is activated immediately inside this
 * callable: there is no money to collect and no order to create.
 */
export const createRazorpayOrder = callableHttps.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Please sign in first');
  }

  const callerUid = context.auth.uid;
  const requestId = String(data?.joinRequestId || data?.requestId || '').trim();
  if (!requestId) {
    throw new functions.https.HttpsError('invalid-argument', 'Missing booking request');
  }

  await assertActiveAccount(callerUid);

  // The caller has already been checked against live Firebase Auth by
  // `assertActiveAccount`. Verify the other booking party's live phone
  // before the transaction; the transaction re-checks both identities.
  let expectedStudentId = '';
  let expectedOwnerId = '';
  let expectedPeerId = '';
  let expectedPeerRole = '';
  const preliminaryRequest = await db
    .collection('joinRequests')
    .doc(requestId)
    .get();
  if (preliminaryRequest.exists) {
    const preliminaryData = preliminaryRequest.data() as Record<string, any>;
    expectedStudentId = String(preliminaryData.studentId || '').trim();
    expectedOwnerId = String(preliminaryData.ownerId || '').trim();
    if (expectedStudentId === callerUid) {
      expectedPeerId = expectedOwnerId;
    } else if (expectedOwnerId === callerUid) {
      expectedPeerId = expectedStudentId;
    }
    if (expectedPeerId) {
      const preliminaryPeer = await db
        .collection('users')
        .doc(expectedPeerId)
        .get();
      expectedPeerRole = participantRole(preliminaryPeer);
      await assertLiveParticipantPhone(expectedPeerId, expectedPeerRole);
    }
  }

  const inspectionInput: InspectionInput = {
    requestId,
    callerUid,
    expectedStudentId,
    expectedOwnerId,
    expectedPeerRole,
  };

  const credentials = readRazorpayCredentials();

  const plan = await db.runTransaction<OrderPlan>(async (transaction) => {
    const inspection = await inspectPayableRequest(
      transaction,
      inspectionInput,
      Date.now(),
    );
    if (inspection.kind === 'already-settled') {
      return { kind: 'already-settled' };
    }
    if (inspection.kind === 'auto-closed') {
      return { kind: 'auto-closed', request: inspection.request };
    }

    const ctx = inspection.context;
    if (ctx.percentage === 0) {
      // A fee-waived booking needs no payment and no payer: whichever
      // participant opens the sheet activates it.
      const activation = await activateWaivedBooking(transaction, ctx);
      return {
        kind: 'waived',
        context: ctx,
        autoClosedRequests: activation.autoClosedRequests,
      };
    }
    if (!ctx.payerIsCaller) {
      return { kind: 'not-payer', context: ctx };
    }
    if (!credentials) {
      console.error('Razorpay credentials are not configured');
      throw new functions.https.HttpsError(
        'failed-precondition',
        'Online payments are not available right now. Please try again later.',
      );
    }
    if (ctx.reusableOrder) {
      // A previously failed attempt is re-armed on the same order so the
      // payer can retry without creating a new order.
      if (
        ctx.payment &&
        String(ctx.payment.status || '') !== 'pending'
      ) {
        transaction.set(
          ctx.paymentRef,
          { status: 'pending', updatedAt: firestore.FieldValue.serverTimestamp() },
          { merge: true },
        );
      }
      if (String(ctx.request.advancePaymentStatus || '') !== 'pending') {
        transaction.update(ctx.requestRef, {
          advancePaymentStatus: 'pending',
          updatedAt: firestore.FieldValue.serverTimestamp(),
        });
      }
      return { kind: 'reused', orderId: ctx.reusableOrder.orderId, context: ctx };
    }
    return { kind: 'create', context: ctx };
  });

  if (plan.kind === 'auto-closed') {
    await notifyAutoClosedRequests([plan.request], 'timeout');
    throw new functions.https.HttpsError(
      'failed-precondition',
      PAYMENT_WINDOW_CLOSED_MESSAGE,
    );
  }
  if (plan.kind === 'already-settled') {
    return alreadySettledResponse();
  }
  if (plan.kind === 'not-payer') {
    return notPayerResponse(plan.context);
  }
  if (plan.kind === 'waived') {
    if (plan.autoClosedRequests.length > 0) {
      await notifyAutoClosedRequests(plan.autoClosedRequests, 'roomTaken');
    }
    await notifyBookingConfirmed(plan.context, 0, true);
    return waivedResponse(plan.context);
  }
  if (plan.kind === 'reused') {
    return checkoutSessionResponse(plan.orderId, credentials!.keyId, plan.context);
  }

  // A new Razorpay order is created outside Firestore (the API call must not
  // run inside a transaction). The commit below re-validates the request.
  const ctx = plan.context;
  const amountPaise = ctx.amount * 100;
  const receipt = buildReceipt(ctx.requestId);

  let order: RazorpayOrder;
  try {
    order = await createRazorpayOrderApi({
      amountPaise,
      currency: PAYMENT_CURRENCY,
      receipt,
      notes: { requestId: ctx.requestId, purpose: 'platform_fee' },
    });
  } catch (error) {
    console.error('Could not create a Razorpay order:', error);
    if (error instanceof RazorpayNotConfiguredError) {
      throw new functions.https.HttpsError(
        'failed-precondition',
        'Online payments are not available right now. Please try again later.',
      );
    }
    throw new functions.https.HttpsError(
      'unavailable',
      'Could not start the payment. Please try again.',
    );
  }

  if (
    !order ||
    !order.id ||
    Number(order.amount) !== amountPaise ||
    String(order.currency || '').toUpperCase() !== PAYMENT_CURRENCY
  ) {
    console.error('Razorpay returned an unexpected order:', order);
    throw new functions.https.HttpsError(
      'unavailable',
      'Could not start the payment. Please try again.',
    );
  }

  type CommitPlan =
    | { kind: 'already-settled' }
    | { kind: 'auto-closed'; request: Record<string, any> }
    | {
        kind: 'waived';
        context: PayableContext;
        autoClosedRequests: Record<string, any>[];
      }
    | { kind: 'not-payer'; context: PayableContext }
    | { kind: 'reused'; orderId: string; context: PayableContext }
    | { kind: 'committed'; context: PayableContext };

  const commit = await db.runTransaction<CommitPlan>(async (transaction) => {
    const inspection = await inspectPayableRequest(
      transaction,
      inspectionInput,
      Date.now(),
    );
    if (inspection.kind === 'already-settled') {
      return { kind: 'already-settled' };
    }
    if (inspection.kind === 'auto-closed') {
      return { kind: 'auto-closed', request: inspection.request };
    }

    const fresh = inspection.context;
    if (fresh.percentage === 0) {
      const activation = await activateWaivedBooking(transaction, fresh);
      return {
        kind: 'waived',
        context: fresh,
        autoClosedRequests: activation.autoClosedRequests,
      };
    }
    if (!fresh.payerIsCaller) {
      return { kind: 'not-payer', context: fresh };
    }
    if (
      fresh.amount !== ctx.amount ||
      fresh.percentage !== ctx.percentage ||
      fresh.payer !== ctx.payer
    ) {
      throw new functions.https.HttpsError(
        'failed-precondition',
        'The platform fee for this booking changed. Please try again.',
      );
    }
    if (fresh.reusableOrder) {
      // A concurrent call created (or re-armed) an order while this one was
      // being created at Razorpay. Use the stored order and let this new
      // order go unused instead of overwriting the pending one.
      return {
        kind: 'reused',
        orderId: fresh.reusableOrder.orderId,
        context: fresh,
      };
    }

    transaction.create(
      db.collection(RAZORPAY_ORDERS_COLLECTION).doc(order.id),
      {
        orderId: order.id,
        requestId: fresh.requestId,
        studentId: fresh.studentId,
        ownerId: fresh.ownerId,
        roomId: fresh.roomId,
        amountPaise,
        amount: fresh.amount,
        feePercentage: fresh.percentage,
        payer: fresh.payer,
        currency: PAYMENT_CURRENCY,
        receipt: String(order.receipt || receipt),
        createdAt: firestore.FieldValue.serverTimestamp(),
        createdBy: callerUid,
      },
    );

    transaction.set(
      fresh.paymentRef,
      {
        requestId: fresh.requestId,
        studentId: fresh.studentId,
        ownerId: fresh.ownerId,
        roomId: fresh.roomId,
        amount: fresh.amount,
        feePercentage: fresh.percentage,
        payer: fresh.payer,
        currency: PAYMENT_CURRENCY,
        method: 'razorpay',
        feeWaived: false,
        status: 'pending',
        razorpayOrderId: order.id,
        razorpayPaymentId: null,
        providerMethod: null,
        reference: null,
        payeeVpa: null,
        orderCreatedAt: firestore.FieldValue.serverTimestamp(),
        verifiedAt: null,
        verifiedBy: null,
        verifiedByUid: null,
        paidAt: null,
        note: null,
        lastFailure: null,
        refundId: null,
        refundStatus: null,
        refundReason: null,
        refundedAt: null,
        updatedAt: firestore.FieldValue.serverTimestamp(),
      },
      { merge: true },
    );

    transaction.update(fresh.requestRef, {
      advancePaymentStatus: 'pending',
      updatedAt: firestore.FieldValue.serverTimestamp(),
    });

    return { kind: 'committed', context: fresh };
  });

  if (commit.kind === 'auto-closed') {
    await notifyAutoClosedRequests([commit.request], 'timeout');
    throw new functions.https.HttpsError(
      'failed-precondition',
      PAYMENT_WINDOW_CLOSED_MESSAGE,
    );
  }
  if (commit.kind === 'already-settled') {
    return alreadySettledResponse();
  }
  if (commit.kind === 'not-payer') {
    return notPayerResponse(commit.context);
  }
  if (commit.kind === 'reused') {
    return checkoutSessionResponse(
      commit.orderId,
      credentials!.keyId,
      commit.context,
    );
  }
  if (commit.kind === 'waived') {
    if (commit.autoClosedRequests.length > 0) {
      await notifyAutoClosedRequests(commit.autoClosedRequests, 'roomTaken');
    }
    await notifyBookingConfirmed(commit.context, 0, true);
    return waivedResponse(commit.context);
  }

  return checkoutSessionResponse(order.id, credentials!.keyId, commit.context);
});

// ---------------------------------------------------------------------------
// verifyRazorpayPayment
// ---------------------------------------------------------------------------

function settlementResponse(result: SettlementResult, requestId: string) {
  if (result.kind === 'settled' || result.kind === 'already-settled') {
    return {
      success: true,
      status: 'verified',
      bookingConfirmed: true,
      alreadySettled: result.kind === 'already-settled',
      amount: result.amount,
      currency: PAYMENT_CURRENCY,
      invoiceId: `INV-${requestId}`,
      message:
        result.kind === 'already-settled'
          ? 'This payment has already been verified. Your booking is confirmed.'
          : 'Payment received — your booking is confirmed.',
    };
  }

  const processed = result.refundState === 'processed';
  return {
    success: true,
    status: processed ? 'refunded' : 'refund_pending',
    bookingConfirmed: false,
    alreadySettled: false,
    amount: result.amount,
    currency: result.currency,
    invoiceId: null,
    refundId: result.refundId,
    message: processed
      ? 'This booking could not be confirmed, so your payment has been refunded to the original payment method.'
      : 'This booking could not be confirmed. Your payment will be refunded to the original payment method within 5–7 business days.',
  };
}

/**
 * Verifies a payment returned by Razorpay Checkout and activates the booking.
 *
 * The Checkout signature is verified with the key secret, then the payment is
 * fetched from Razorpay and captured if it was only authorised. The booking
 * activation itself is the same idempotent transaction the webhook uses.
 */
export const verifyRazorpayPayment = callableHttps.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Please sign in first');
  }
  const callerUid = context.auth.uid;
  const requestId = String(data?.requestId || data?.joinRequestId || '').trim();
  const paymentId = String(
    data?.razorpayPaymentId || data?.razorpay_payment_id || '',
  ).trim();
  const orderId = String(
    data?.razorpayOrderId || data?.razorpay_order_id || '',
  ).trim();
  const signature = String(
    data?.razorpaySignature || data?.razorpay_signature || '',
  ).trim();

  if (!requestId) {
    throw new functions.https.HttpsError('invalid-argument', 'Missing booking request');
  }
  if (!paymentId || !orderId || !signature) {
    throw new functions.https.HttpsError(
      'invalid-argument',
      'Missing payment verification details',
    );
  }

  await assertActiveAccount(callerUid);

  const credentials = readRazorpayCredentials();
  if (!credentials) {
    console.error('Razorpay credentials are not configured');
    throw new functions.https.HttpsError(
      'failed-precondition',
      'Online payments are not available right now. Please try again later.',
    );
  }

  if (
    !verifyRazorpayCheckoutSignature({
      orderId,
      paymentId,
      signature,
      keySecret: credentials.keySecret,
    })
  ) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'We could not verify this payment. If money was deducted, it will be refunded automatically.',
    );
  }

  const orderSnapshot = await db
    .collection(RAZORPAY_ORDERS_COLLECTION)
    .doc(orderId)
    .get();
  const order = orderSnapshot.exists
    ? (orderSnapshot.data() as Record<string, any>)
    : null;
  if (!order || String(order.requestId || '') !== requestId) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'That payment order does not belong to this booking.',
    );
  }
  const studentId = String(order.studentId || '').trim();
  const ownerId = String(order.ownerId || '').trim();
  if (callerUid !== studentId && callerUid !== ownerId) {
    throw new functions.https.HttpsError(
      'permission-denied',
      'This payment belongs to somebody else.',
    );
  }

  // Both participants of a booking must still have live verified phones when
  // the captured payment is about to activate the tenancy. The caller was
  // checked above; the other party is checked here.
  const peerUid = callerUid === studentId ? ownerId : studentId;
  if (peerUid) {
    const peerSnapshot = await db.collection('users').doc(peerUid).get();
    await assertLiveParticipantPhone(peerUid, participantRole(peerSnapshot));
  }

  let payment: RazorpayPayment;
  try {
    payment = await fetchRazorpayPayment(paymentId);
  } catch (error) {
    console.error('Could not fetch the Razorpay payment:', error);
    if (error instanceof RazorpayNotConfiguredError) {
      throw new functions.https.HttpsError(
        'failed-precondition',
        'Online payments are not available right now. Please try again later.',
      );
    }
    throw new functions.https.HttpsError(
      'unavailable',
      'We could not confirm this payment with Razorpay. Please try again.',
    );
  }

  if (
    String(payment.id || '') !== paymentId ||
    String(payment.order_id || '') !== orderId
  ) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'This payment does not belong to this booking.',
    );
  }

  const orderCurrency = String(order.currency || PAYMENT_CURRENCY).toUpperCase();
  const expectedPaise = Number(order.amountPaise);
  if (
    Number(payment.amount) !== expectedPaise ||
    String(payment.currency || '').toUpperCase() !== orderCurrency
  ) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'The payment amount does not match this booking.',
    );
  }

  // If the payment was already refunded (for example by the webhook when the
  // booking could no longer be confirmed), report that instead of trying to
  // settle or refund it again.
  const alreadyRefunded =
    String(payment.status || '') === 'refunded' ||
    Number(payment.amount_refunded || 0) > 0 ||
    !!payment.refund_status;
  if (alreadyRefunded) {
    const refundSnapshot = await db
      .collection(PAYMENT_REFUNDS_COLLECTION)
      .doc(paymentId)
      .get();
    const refundId = refundSnapshot.exists
      ? (refundSnapshot.get('refundId') as string | null) || null
      : null;
    return {
      success: true,
      status: 'refunded',
      bookingConfirmed: false,
      alreadySettled: false,
      amount: Number(order.amount || 0),
      currency: PAYMENT_CURRENCY,
      invoiceId: null,
      refundId,
      message:
        'This booking could not be confirmed, so your payment has been refunded to the original payment method.',
    };
  }

  // Payments which are only authorised are captured explicitly. The order is
  // also created with automatic capture; this is a safety net for accounts
  // where capture is left manual.
  let settledPayment: RazorpayPayment = payment;
  if (String(payment.status || '') === 'authorized') {
    try {
      const captured = await captureRazorpayPayment(
        paymentId,
        expectedPaise,
        orderCurrency,
      );
      if (
        captured &&
        (String(captured.status || '') === 'captured' || captured.captured === true)
      ) {
        settledPayment = {
          ...payment,
          ...captured,
          amount: Number(captured.amount ?? expectedPaise),
          currency: String(captured.currency || orderCurrency),
          status: 'captured',
        };
      } else {
        settledPayment = { ...payment, ...captured };
      }
    } catch (error) {
      console.error('Could not capture the Razorpay payment:', error);
      try {
        settledPayment = await fetchRazorpayPayment(paymentId);
      } catch (fetchError) {
        console.error('Could not re-fetch the Razorpay payment:', fetchError);
        settledPayment = payment;
      }
    }
  }

  if (String(settledPayment.status || '') !== 'captured') {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'This payment was not completed. Please try again.',
    );
  }

  const result = await settleCapturedPayment({
    paymentId,
    orderId,
    amountPaise: expectedPaise,
    currency: orderCurrency,
    source: 'checkout',
    actorUid: callerUid,
    providerMethod: String(settledPayment.method || ''),
  });

  return settlementResponse(result, requestId);
});

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

/** Reads the exact raw request body used for the webhook signature. */
function rawRequestBody(req: functions.https.Request): Buffer {
  const raw = (req as unknown as { rawBody?: Buffer | string }).rawBody;
  if (Buffer.isBuffer(raw)) return raw;
  if (typeof raw === 'string') return Buffer.from(raw, 'utf8');
  if (req.body) {
    if (Buffer.isBuffer(req.body)) return req.body;
    if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
    return Buffer.from(JSON.stringify(req.body), 'utf8');
  }
  return Buffer.alloc(0);
}

/**
 * Records a failed payment attempt without closing the order.
 *
 * A failed attempt does not block a retry on the same Razorpay order: the
 * order stays open and the app can open checkout again.
 */
async function recordFailedPayment(input: {
  paymentId: string;
  orderId: string;
  errorCode: string;
  errorDescription: string;
  errorReason: string;
  providerMethod: string;
}): Promise<boolean> {
  const orderSnapshot = await db
    .collection(RAZORPAY_ORDERS_COLLECTION)
    .doc(input.orderId)
    .get();
  const requestId = String(orderSnapshot.get('requestId') || '').trim();
  if (!requestId) return false;

  const paymentRef = db.collection('payments').doc(requestId);
  const requestRef = db.collection('joinRequests').doc(requestId);
  return db.runTransaction(async (transaction) => {
    const [snapshot, requestSnapshot] = await transaction.getAll(
      paymentRef,
      requestRef,
    );
    if (!snapshot.exists) return false;
    const payment = snapshot.data() as Record<string, any>;
    const status = String(payment.status || '');
    if (status === 'verified' || status === 'refunded') return false;
    if (String(payment.razorpayOrderId || '') !== input.orderId) return false;

    transaction.set(
      paymentRef,
      {
        status: 'failed',
        lastFailure: {
          paymentId: input.paymentId,
          errorCode: input.errorCode || null,
          errorDescription: input.errorDescription || null,
          errorReason: input.errorReason || null,
          providerMethod: input.providerMethod || null,
          failedAt: firestore.FieldValue.serverTimestamp(),
        },
        updatedAt: firestore.FieldValue.serverTimestamp(),
      },
      { merge: true },
    );

    if (requestSnapshot.exists) {
      const request = requestSnapshot.data() as Record<string, any>;
      const alreadyPaid =
        isActiveBookingStatus(String(request.status || '')) ||
        request.advancePaid === true ||
        request.platformCutTaken === true ||
        String(request.advancePaymentStatus || '').trim() === 'verified';
      if (!alreadyPaid) {
        transaction.update(requestRef, {
          advancePaymentStatus: 'failed',
          updatedAt: firestore.FieldValue.serverTimestamp(),
        });
      }
    }
    return true;
  });
}

/** Marks a refund initiated by this service as processed from a webhook. */
async function recordRefundWebhook(input: {
  paymentId: string;
  refundId: string;
  processed: boolean;
  status: string;
}): Promise<void> {
  const refundRef = db.collection(PAYMENT_REFUNDS_COLLECTION).doc(input.paymentId);
  const snapshot = await refundRef.get();
  if (!snapshot.exists) return;
  const data = snapshot.data() as Record<string, any>;
  const state =
    input.processed || input.status === 'processed'
      ? 'processed'
      : String(data.state || 'pending');

  await refundRef.set(
    {
      refundId: input.refundId || data.refundId || null,
      state,
      status: input.status || state,
      ...(state === 'processed'
        ? { processedAt: firestore.FieldValue.serverTimestamp() }
        : {}),
      updatedAt: firestore.FieldValue.serverTimestamp(),
    },
    { merge: true },
  );

  const requestId = String(data.requestId || '').trim();
  if (!requestId) return;
  const paymentRef = db.collection('payments').doc(requestId);
  await db.runTransaction(async (transaction) => {
    const paymentSnapshot = await transaction.get(paymentRef);
    if (!paymentSnapshot.exists) return;
    const payment = paymentSnapshot.data() as Record<string, any>;
    if (String(payment.razorpayPaymentId || '') !== input.paymentId) return;
    transaction.set(
      paymentRef,
      {
        status: 'refunded',
        refundStatus: state,
        refundId: input.refundId || payment.refundId || null,
        updatedAt: firestore.FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
  });
}

async function handleWebhookEvent(
  eventName: string,
  event: Record<string, any>,
): Promise<Record<string, any>> {
  const payload =
    event && typeof event.payload === 'object' && event.payload
      ? (event.payload as Record<string, any>)
      : {};

  if (eventName === 'payment.captured' || eventName === 'order.paid') {
    const paymentEntity = payload?.payment?.entity;
    const orderEntity = payload?.order?.entity;
    if (!paymentEntity || typeof paymentEntity !== 'object') {
      return { handled: false, reason: 'no_payment_entity' };
    }
    const paymentId = String(paymentEntity.id || '').trim();
    const orderId = String(
      paymentEntity.order_id || orderEntity?.id || '',
    ).trim();
    const amount = Number(
      paymentEntity.amount ?? orderEntity?.amount_paid ?? orderEntity?.amount,
    );
    const currency = String(
      paymentEntity.currency || orderEntity?.currency || PAYMENT_CURRENCY,
    ).toUpperCase();
    const paymentStatus = String(paymentEntity.status || '').trim().toLowerCase();
    if (!paymentId || !orderId || !Number.isFinite(amount) || amount <= 0) {
      return { handled: false, reason: 'incomplete_payment' };
    }
    if (paymentStatus && paymentStatus !== 'captured') {
      return { handled: false, reason: `payment_status_${paymentStatus}` };
    }
    const result = await settleCapturedPayment({
      paymentId,
      orderId,
      amountPaise: amount,
      currency,
      source: 'webhook',
      providerMethod: String(paymentEntity.method || ''),
    });
    return { handled: true, outcome: result.kind };
  }

  if (eventName === 'payment.failed') {
    const entity = payload?.payment?.entity;
    if (!entity || typeof entity !== 'object') {
      return { handled: false, reason: 'no_payment_entity' };
    }
    const paymentId = String(entity.id || '').trim();
    const orderId = String(entity.order_id || '').trim();
    if (!paymentId || !orderId) {
      return { handled: false, reason: 'incomplete_payment' };
    }
    const recorded = await recordFailedPayment({
      paymentId,
      orderId,
      errorCode: String(entity.error_code || ''),
      errorDescription: String(entity.error_description || ''),
      errorReason: String(entity.error_reason || ''),
      providerMethod: String(entity.method || ''),
    });
    return { handled: recorded, outcome: 'failed_recorded' };
  }

  if (eventName === 'refund.created' || eventName === 'refund.processed') {
    const entity = payload?.refund?.entity;
    if (!entity || typeof entity !== 'object') {
      return { handled: false, reason: 'no_refund_entity' };
    }
    const paymentId = String(entity.payment_id || '').trim();
    const refundId = String(entity.id || '').trim();
    if (!paymentId || !refundId) {
      return { handled: false, reason: 'incomplete_refund' };
    }
    await recordRefundWebhook({
      paymentId,
      refundId,
      processed: eventName === 'refund.processed',
      status: String(entity.status || ''),
    });
    return { handled: true, outcome: eventName };
  }

  return { handled: false, reason: 'unhandled_event' };
}

/**
 * Razorpay webhook endpoint.
 *
 * The `X-Razorpay-Signature` header is verified over the raw request body.
 * Handled events:
 *  - `payment.captured` and `order.paid` settle (or refund) the payment,
 *  - `payment.failed` records the failure without blocking a retry,
 *  - `refund.created` / `refund.processed` update our refund record.
 *
 * Every handler is idempotent; answer 200 for duplicates and ignored events
 * so Razorpay does not retry them.
 */
export const razorpayWebhook = functions.https.onRequest(async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }

  const webhookSecret = readRazorpayWebhookSecret();
  if (!webhookSecret) {
    console.error('RAZORPAY_WEBHOOK_SECRET is not configured — rejecting webhook');
    res.status(503).json({ error: 'webhook_not_configured' });
    return;
  }

  const rawBody = rawRequestBody(req);
  const signature =
    req.get('X-Razorpay-Signature') ||
    req.get('x-razorpay-signature') ||
    undefined;
  if (
    !verifyRazorpayWebhookSignature({
      rawBody,
      signature,
      webhookSecret,
    })
  ) {
    res.status(400).json({ error: 'invalid_signature' });
    return;
  }

  let event: Record<string, any>;
  try {
    event = JSON.parse(rawBody.toString('utf8')) as Record<string, any>;
  } catch (_) {
    res.status(400).json({ error: 'invalid_payload' });
    return;
  }

  const eventName = String(event?.event || '').trim();
  try {
    const outcome = await handleWebhookEvent(eventName, event);
    res.status(200).json({ received: true, ...outcome });
  } catch (error) {
    console.error(`Razorpay webhook ${eventName} failed:`, error);
    res.status(500).json({ error: 'webhook_processing_failed' });
  }
});

/**
 * Retries refunds which could not be sent immediately (for example because
 * Razorpay was unreachable). The refund record carries the idempotency key,
 * so a retry can never refund twice.
 */
export const retryPendingRazorpayRefunds = functions.pubsub
  .schedule('every 15 minutes')
  .onRun(async () => {
    const snapshot = await db
      .collection(PAYMENT_REFUNDS_COLLECTION)
      .where('state', '==', 'pending')
      .limit(25)
      .get();
    let processed = 0;
    for (const doc of snapshot.docs) {
      const result = await processRazorpayRefund(doc.id);
      if (result.state === 'processed') processed += 1;
    }
    console.log(
      `Razorpay refund retry: checked ${snapshot.size}, processed ${processed}`,
    );
    return { checked: snapshot.size, processed };
  });
