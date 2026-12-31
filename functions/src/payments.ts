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
  readLiveParticipantProfile,
} from './accounts';
import {
  AWAITING_PAYMENT_STATUSES,
  canActAsRoomOwner,
  canBookAsStudent,
  hasValidBookingParties,
  isAwaitingPaymentStatus,
  isRequestExpiredUnpaid,
  paymentIsAwaitingSettlement,
  timestampMillis,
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
  RazorpayPaymentLink,
  RazorpayPaymentLinkPayment,
  RazorpayQrCode,
  RazorpayQrPayment,
  cancelRazorpayPaymentLink as cancelRazorpayPaymentLinkApi,
  captureRazorpayPayment,
  closeRazorpayQrCode,
  createRazorpayOrder as createRazorpayOrderApi,
  createRazorpayPaymentLink as createRazorpayPaymentLinkApi,
  createRazorpayQrCode,
  fetchRazorpayOrder,
  fetchRazorpayPayment,
  fetchRazorpayPaymentLink,
  fetchRazorpayQrCode,
  fetchRazorpayQrPayments,
  readRazorpayCredentials,
  readRazorpayWebhookSecret,
  refundRazorpayPayment,
  verifyRazorpayCheckoutSignature,
  verifyRazorpayWebhookSignature,
} from './razorpay';
import {
  fetchAndDecodeUpiQr,
  isDirectUpiUri,
  upiUriMatchesAmount,
} from './qrDecode';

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
const PAYMENT_BUSINESS_NAME = 'DormDost';
const RAZORPAY_ORDERS_COLLECTION = 'razorpayOrders';
const RAZORPAY_PAYMENT_LINKS_COLLECTION = 'razorpayPaymentLinks';
const PAYMENT_REFUNDS_COLLECTION = 'paymentRefunds';
const PAYMENT_WINDOW_CLOSED_MESSAGE =
  'This booking request was closed automatically because the platform fee was not paid within 24 hours.';
// Payment Links (rendered as a QR code in the app) stay valid for 30 minutes.
// Razorpay requires `expire_by` to be at least 15 minutes in the future.
const PAYMENT_LINK_TTL_SECONDS = 30 * 60;
// Every Payment Link reference id starts with this prefix. Razorpay copies
// the reference id into the internal order's `receipt`, which lets the
// webhook map a captured link payment back to its link.
const PAYMENT_LINK_REFERENCE_PREFIX = 'ddlink_';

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

/**
 * A reference id which is unique for every Razorpay Payment Link.
 *
 * `reference_id` is returned by Razorpay on the link and copied into the
 * internal order's `receipt` once the link is paid, so the webhook can find
 * the link again. Kept well below Razorpay's 40 character limit.
 */
function buildPaymentLinkReference(requestId: string): string {
  const compact = requestId.replace(/[^A-Za-z0-9]/g, '');
  const tail = compact.slice(-10) || 'booking';
  return `${PAYMENT_LINK_REFERENCE_PREFIX}${tail}_${crypto
    .randomBytes(4)
    .toString('hex')}`;
}

/** Converts a Firestore timestamp-like value to an ISO-8601 string. */
function timestampToIso(value: unknown): string {
  const millis = timestampMillis(value);
  if (millis === null) return '';
  return new Date(millis).toISOString();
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
  reusablePaymentLink: { linkId: string; data: Record<string, any> } | null;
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

  // The owner's acceptance starts the payment obligation. Paying confirms
  // the booking directly — `studentConfirmed` is only the legacy state that
  // older app versions wrote after their separate confirmation tap.
  if (!isAwaitingPaymentStatus(status)) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      status === 'cancelled'
        ? 'This booking was cancelled'
        : status === 'rejected'
          ? 'This booking request was declined'
          : status === 'pending'
            ? 'The owner has to approve your request before you can pay'
            : 'This booking is not awaiting payment',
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

  // An unexpired Payment Link (QR code) can be shown again instead of
  // creating a new Razorpay link every time the payment sheet is opened.
  let reusablePaymentLink: { linkId: string; data: Record<string, any> } | null =
    null;
  const existingLinkId = String(payment?.paymentLinkId || '').trim();
  if (payerIsCaller && percentage > 0 && existingLinkId && amount > 0) {
    const linkSnapshot = await transaction.get(
      db.collection(RAZORPAY_PAYMENT_LINKS_COLLECTION).doc(existingLinkId),
    );
    if (linkSnapshot.exists) {
      const linkData = linkSnapshot.data() as Record<string, any>;
      const linkExpiresAt = timestampMillis(linkData.expiresAt);
      if (
        String(linkData.status || '') === 'created' &&
        String(linkData.requestId || '') === input.requestId &&
        String(linkData.currency || '').toUpperCase() === PAYMENT_CURRENCY &&
        Number(linkData.amountPaise) === amount * 100 &&
        Number(linkData.feePercentage) === percentage &&
        String(linkData.payer || '') === payer &&
        String(linkData.createdBy || '') === input.callerUid &&
        typeof linkData.shortUrl === 'string' &&
        linkData.shortUrl.trim() !== '' &&
        (linkExpiresAt === null || linkExpiresAt > nowMs)
      ) {
        reusablePaymentLink = { linkId: existingLinkId, data: linkData };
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
      reusablePaymentLink,
    },
  };
}

/**
 * Runs the pre-transaction checks shared by the payment callables: the caller
 * must still be an active account, the booking request is read once and the
 * other party's live verified phone is checked before the transaction starts.
 * The transaction itself re-validates both identities.
 */
async function buildPaymentInspectionInput(
  requestId: string,
  callerUid: string,
): Promise<InspectionInput> {
  // The live account check and the preliminary request read are
  // independent; starting them together hides the Firestore read behind the
  // live Auth lookup while the account error keeps its precedence.
  const [accountOutcome, preliminaryOutcome] = await Promise.allSettled([
    assertActiveAccount(callerUid),
    db.collection('joinRequests').doc(requestId).get(),
  ]);
  if (accountOutcome.status === 'rejected') throw accountOutcome.reason;
  if (preliminaryOutcome.status === 'rejected') {
    throw preliminaryOutcome.reason;
  }

  let expectedStudentId = '';
  let expectedOwnerId = '';
  let expectedPeerId = '';
  let expectedPeerRole = '';
  const preliminaryRequest = preliminaryOutcome.value;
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
      expectedPeerRole = (
        await readLiveParticipantProfile(expectedPeerId)
      ).role;
    }
  }

  return {
    requestId,
    callerUid,
    expectedStudentId,
    expectedOwnerId,
    expectedPeerRole,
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
  source: 'checkout' | 'webhook' | 'payment_link';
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

      // Payment is possible from the owner's acceptance (`ownerConfirmed`)
      // as well as from the legacy `studentConfirmed` state written by older
      // app versions. Anything else — pending, already active, closed — is
      // not payable and a captured payment is refunded.
      if (!isAwaitingPaymentStatus(requestStatus)) {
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
          verifiedBy:
            input.source === 'checkout'
              ? 'razorpay'
              : input.source === 'payment_link'
                ? 'razorpay_payment_link'
                : 'razorpay_webhook',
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
        ? `The ${ctx.percentage}% DormDost platform fee ` +
          `(₹${ctx.amount}) is paid by the room owner. You only pay the rent ` +
          'directly with the owner.'
        : `The ${ctx.percentage}% DormDost platform fee ` +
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
    name: PAYMENT_BUSINESS_NAME,
    description: `DormDost platform fee (${ctx.percentage}% of rent)`,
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
 * booking is waiting for the platform fee — right after the owner accepted
 * it (`ownerConfirmed`) or in the legacy `studentConfirmed` state. Paying is
 * the confirmation; there is no separate student confirmation step. The
 * amount and the payer come from the terms stored on the join request —
 * never from the client.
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

  const inspectionInput = await buildPaymentInspectionInput(
    requestId,
    callerUid,
  );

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

// ---------------------------------------------------------------------------
// Payment Links (QR code payments)
// ---------------------------------------------------------------------------
//
// A QR code payment is a Razorpay Standard Payment Link: the server creates
// the link for the agreed platform fee, the app renders its `short_url` as a
// QR code (and offers to open it), and the booking is settled automatically as
// soon as Razorpay reports the link as paid — either from the app's status
// call, the `payment_link.paid` / `payment.captured` webhook, or the periodic
// reconciliation sweep. There is no administrator verification step here
// either.

type PaymentLinkRefresh =
  | { kind: 'missing' }
  | { kind: 'pending'; expiresAt: string }
  | { kind: 'expired' }
  | { kind: 'cancelled' }
  | {
      kind: 'settled';
      linkStatus: 'paid';
      settlementStatus: 'verified' | 'refunded' | 'refund_pending';
      outcome: 'settled' | 'already-settled' | 'refund';
      response: Record<string, any>;
    };

function paymentLinkTerms(link: Record<string, any>): {
  linkId: string;
  requestId: string;
  studentId: string;
  ownerId: string;
  roomId: string;
  amountPaise: number;
  amount: number;
  feePercentage: number;
  payer: string;
  currency: string;
  referenceId: string;
  createdBy: string;
} | null {
  const terms = {
    linkId: String(link.linkId || '').trim(),
    requestId: String(link.requestId || '').trim(),
    studentId: String(link.studentId || '').trim(),
    ownerId: String(link.ownerId || '').trim(),
    roomId: String(link.roomId || '').trim(),
    amountPaise: Number(link.amountPaise),
    amount: Number(link.amount),
    feePercentage: Number(link.feePercentage),
    payer: String(link.payer || '').trim(),
    currency: String(link.currency || PAYMENT_CURRENCY).toUpperCase(),
    referenceId: String(link.referenceId || '').trim(),
    createdBy: String(link.createdBy || '').trim(),
  };
  if (
    !terms.linkId ||
    !terms.requestId ||
    !terms.studentId ||
    !terms.ownerId ||
    !terms.roomId ||
    !Number.isFinite(terms.amountPaise) ||
    terms.amountPaise <= 0 ||
    !Number.isFinite(terms.amount) ||
    terms.amount <= 0 ||
    !Number.isFinite(terms.feePercentage) ||
    terms.feePercentage <= 0 ||
    !terms.payer ||
    terms.currency !== PAYMENT_CURRENCY
  ) {
    return null;
  }
  return terms;
}

function pickCapturedLinkPayment(
  payments: RazorpayPaymentLinkPayment[] | null | undefined,
  expectedAmountPaise: number,
  explicitPaymentId?: string,
): RazorpayPaymentLinkPayment | null {
  const list = Array.isArray(payments) ? payments : [];
  if (explicitPaymentId) {
    const match = list.find(
      (payment) => String(payment?.payment_id || '') === explicitPaymentId,
    );
    if (match) return match;
  }
  const captured = list.filter(
    (payment) => String(payment?.status || '').toLowerCase() === 'captured',
  );
  const candidates = captured.length > 0 ? captured : list;
  return (
    candidates.find(
      (payment) => Number(payment?.amount) === expectedAmountPaise,
    ) ||
    candidates[0] ||
    null
  );
}

/** Picks the captured payment of a direct UPI QR code (if it was paid). */
function pickCapturedQrPayment(
  payments: RazorpayQrPayment[] | null | undefined,
  expectedAmountPaise: number,
  explicitPaymentId?: string,
): RazorpayQrPayment | null {
  const list = Array.isArray(payments) ? payments : [];
  const captured = list.filter(
    (payment) =>
      String(payment?.status || '').toLowerCase() === 'captured' ||
      payment?.captured === true,
  );
  if (explicitPaymentId) {
    const match = captured.find(
      (payment) => String(payment?.id || '') === explicitPaymentId,
    );
    if (match) return match;
  }
  return (
    captured.find(
      (payment) => Number(payment?.amount) === expectedAmountPaise,
    ) ||
    captured[0] ||
    null
  );
}

type DirectUpiQrCreation = {
  kind: 'qr';
  id: string;
  shortUrl: string;
  expiresAtSeconds: number;
  imageUrl: string | null;
};

/**
 * Creates a Razorpay direct UPI QR Code and returns the `upi://pay?...`
 * intent encoded in it. Scanning that QR with any UPI app opens the pay
 * screen directly (no Razorpay page in between). The QR is single-use,
 * fixed-amount and expires with the payment window.
 */
async function createDirectUpiQrPayment(params: {
  amountPaise: number;
  description: string;
  expireBy: number;
  requestId: string;
  referenceId: string;
}): Promise<DirectUpiQrCreation> {
  const qr = await createRazorpayQrCode({
    amountPaise: params.amountPaise,
    description: params.description,
    name: PAYMENT_BUSINESS_NAME,
    expireBy: params.expireBy,
    notes: {
      requestId: params.requestId,
      purpose: 'platform_fee',
      linkRef: params.referenceId,
    },
  });
  try {
    if (
      !qr ||
      !String(qr.id || '').startsWith('qr_') ||
      Number(qr.payment_amount) !== params.amountPaise ||
      (qr.currency &&
        String(qr.currency).toUpperCase() !== PAYMENT_CURRENCY) ||
      (qr.status && String(qr.status).toLowerCase() !== 'active')
    ) {
      throw new Error('Razorpay returned an unexpected UPI QR code');
    }
    // Razorpay can return the raw QR content in `image_content` when the
    // `qr_image_content` feature is enabled; otherwise decode the QR from
    // the hosted image.
    let upiUri = String(qr.image_content || '').trim();
    if (!upiUri) {
      upiUri = String(
        (await fetchAndDecodeUpiQr(String(qr.image_url || ''))) || '',
      ).trim();
    }
    if (
      !isDirectUpiUri(upiUri) ||
      !upiUriMatchesAmount(upiUri, params.amountPaise)
    ) {
      throw new Error(
        'Could not decode a direct UPI payment QR matching the fee amount',
      );
    }
    const returnedCloseBy = Number(qr.close_by);
    return {
      kind: 'qr',
      id: qr.id,
      shortUrl: upiUri,
      expiresAtSeconds:
        Number.isFinite(returnedCloseBy) && returnedCloseBy > 0
          ? returnedCloseBy
          : params.expireBy,
      imageUrl: String(qr.image_url || '').trim() || null,
    };
  } catch (error) {
    // A QR we cannot show must not stay payable in the background.
    try {
      await closeRazorpayQrCode(qr.id);
    } catch (_) {
      // Best effort only; the fallback Payment Link keeps the flow working.
    }
    throw error;
  }
}

/**
 * Direct UPI QR payments have no Razorpay order of their own (`order_id` is
 * null). Settlement still runs through `settleCapturedPayment`, which needs an
 * order mapping in `razorpayOrders`, so every QR code gets a deterministic
 * synthetic mapping id derived from its `qr_...` id.
 */
function qrSettlementOrderId(qrCodeId: string): string {
  return `upiqr_${qrCodeId}`;
}

/** Closes a QR code we created but could not use. Never throws. */
async function closeQrQuietly(qrCodeId: string): Promise<void> {
  try {
    await closeRazorpayQrCode(qrCodeId);
  } catch (error) {
    console.error('Could not close an unused Razorpay UPI QR code:', error);
  }
}

/** Cancels/closes whichever kind of payment request we created. */
async function cancelCreatedPaymentQuietly(
  id: string,
  kind: 'qr' | 'payment_link',
): Promise<void> {
  if (kind === 'qr') {
    await closeQrQuietly(id);
    return;
  }
  await cancelPaymentLinkQuietly(id);
}

/**
 * Creates the `razorpayOrders/{orderId}` mapping for the internal order
 * Razorpay generates when a Payment Link is paid (or the synthetic mapping of
 * a direct UPI QR code). Idempotent: an existing mapping (for example created
 * by a concurrent webhook) is left untouched.
 */
async function materializePaymentLinkOrder(
  orderId: string,
  linkId: string,
): Promise<boolean> {
  return db.runTransaction(async (transaction) => {
    const orderRef = db.collection(RAZORPAY_ORDERS_COLLECTION).doc(orderId);
    const linkRef = db
      .collection(RAZORPAY_PAYMENT_LINKS_COLLECTION)
      .doc(linkId);
    const [orderSnapshot, linkSnapshot] = await transaction.getAll(
      orderRef,
      linkRef,
    );
    if (orderSnapshot.exists) {
      if (
        linkSnapshot.exists &&
        String(linkSnapshot.get('orderId') || '') !== orderId
      ) {
        transaction.set(
          linkRef,
          { orderId, updatedAt: firestore.FieldValue.serverTimestamp() },
          { merge: true },
        );
      }
      return true;
    }
    if (!linkSnapshot.exists) return false;
    const link = linkSnapshot.data() as Record<string, any>;
    const terms = paymentLinkTerms(link);
    if (!terms) return false;

    transaction.create(orderRef, {
      orderId,
      requestId: terms.requestId,
      studentId: terms.studentId,
      ownerId: terms.ownerId,
      roomId: terms.roomId,
      amountPaise: terms.amountPaise,
      amount: terms.amount,
      feePercentage: terms.feePercentage,
      payer: terms.payer,
      currency: terms.currency,
      receipt: terms.referenceId,
      source: link.kind === 'qr' ? 'upi_qr' : 'payment_link',
      linkId: terms.linkId,
      createdAt: firestore.FieldValue.serverTimestamp(),
      createdBy: terms.createdBy || null,
    });
    transaction.set(
      linkRef,
      { orderId, updatedAt: firestore.FieldValue.serverTimestamp() },
      { merge: true },
    );
    return true;
  });
}

/**
 * Finds the Payment Link which belongs to an order that is not in
 * `razorpayOrders` yet (a `payment.captured` / `order.paid` webhook for a link
 * payment can arrive before the app has polled the link).
 */
async function findWebhookPaymentLink(hints: {
  orderId: string;
  amountPaise: number;
  currency: string;
  receiptHint?: string;
  linkRefHint?: string;
  requestIdHint?: string;
  linkKind?: 'qr';
}): Promise<string | null> {
  let receipt = String(hints.receiptHint || '').trim();
  let linkRef = String(hints.linkRefHint || '').trim();
  let requestId = String(hints.requestIdHint || '').trim();
  let orderAmountPaise = hints.amountPaise;
  let currency = hints.currency;

  // The webhook payload may not carry the order receipt or notes. One fetch
  // of the Razorpay order resolves both: `receipt` equals the Payment Link's
  // reference id and the link notes are copied onto the internal order.
  if (!linkRef && !receipt && String(hints.orderId || '').trim()) {
    try {
      const order = await fetchRazorpayOrder(hints.orderId);
      if (order) {
        receipt = String(order.receipt || '').trim();
        const notes = (order.notes || {}) as Record<string, any>;
        linkRef = String(notes.linkRef || '').trim();
        requestId = requestId || String(notes.requestId || '').trim();
        if (Number.isFinite(Number(order.amount)) && Number(order.amount) > 0) {
          orderAmountPaise = Number(order.amount);
        }
        if (order.currency) currency = String(order.currency).toUpperCase();
      }
    } catch (error) {
      console.error(
        'Could not fetch the Razorpay order for an unknown payment:',
        error,
      );
    }
  }

  const reference = linkRef || receipt;
  if (!reference && !requestId) return null;

  const candidates: firestore.QueryDocumentSnapshot[] = [];
  if (reference) {
    const byReference = await db
      .collection(RAZORPAY_PAYMENT_LINKS_COLLECTION)
      .where('referenceId', '==', reference)
      .limit(5)
      .get();
    candidates.push(...byReference.docs);
  }
  if (candidates.length === 0 && requestId) {
    const byRequest = await db
      .collection(RAZORPAY_PAYMENT_LINKS_COLLECTION)
      .where('requestId', '==', requestId)
      .limit(10)
      .get();
    candidates.push(...byRequest.docs);
  }

  for (const doc of candidates) {
    const link = doc.data() as Record<string, any>;
    if (String(link.status || 'created') === 'cancelled') continue;
    if (hints.linkKind && String(link.kind || '') !== hints.linkKind) continue;
    if (
      Number(link.amountPaise) === orderAmountPaise &&
      String(link.currency || PAYMENT_CURRENCY).toUpperCase() === currency &&
      (!requestId || String(link.requestId || '') === requestId)
    ) {
      return doc.id;
    }
  }
  return null;
}

/**
 * Settles a paid Payment Link or direct UPI QR code after its order mapping
 * has been materialized. Shared by both payment kinds so polling, webhooks
 * and reconciliation all go through the same idempotent transaction.
 */
async function settlePaidPaymentLink(input: {
  linkId: string;
  linkRef: firestore.DocumentReference;
  link: Record<string, any>;
  requestId: string;
  orderId: string;
  paymentId: string;
  pickedAmount?: number;
  providerMethod: string;
  source: 'payment_link' | 'webhook';
  actorUid?: string;
}): Promise<PaymentLinkRefresh> {
  const {
    linkId,
    linkRef,
    link,
    requestId,
    orderId,
    paymentId,
    providerMethod,
  } = input;
  const pickedAmount = Number(input.pickedAmount);
  const amountPaise =
    Number.isFinite(pickedAmount) && pickedAmount > 0
      ? Math.round(pickedAmount)
      : Number(link.amountPaise);
  const materialized = await materializePaymentLinkOrder(orderId, linkId);
  if (!materialized) {
    console.error(
      'Could not materialize the order of a paid Razorpay payment:',
      linkId,
    );
    return { kind: 'pending', expiresAt: timestampToIso(link.expiresAt) };
  }

  await linkRef.set(
    {
      status: 'paid',
      orderId,
      paymentId,
      providerMethod: providerMethod || null,
      paidAt: firestore.FieldValue.serverTimestamp(),
      updatedAt: firestore.FieldValue.serverTimestamp(),
    },
    { merge: true },
  );

  const result = await settleCapturedPayment({
    paymentId,
    orderId,
    amountPaise,
    currency: String(link.currency || PAYMENT_CURRENCY).toUpperCase(),
    source: input.source,
    actorUid: input.actorUid,
    providerMethod,
  });
  const response = settlementResponse(result, requestId);
  const settlementStatus: 'verified' | 'refunded' | 'refund_pending' =
    response.status === 'verified'
      ? 'verified'
      : response.status === 'refunded'
        ? 'refunded'
        : 'refund_pending';

  await linkRef.set(
    {
      status: 'paid',
      orderId,
      paymentId,
      providerMethod: providerMethod || null,
      settlement: response,
      settlementOutcome: result.kind,
      settledAt: firestore.FieldValue.serverTimestamp(),
      updatedAt: firestore.FieldValue.serverTimestamp(),
    },
    { merge: true },
  );

  return {
    kind: 'settled',
    linkStatus: 'paid',
    settlementStatus,
    outcome:
      result.kind === 'settled'
        ? 'settled'
        : result.kind === 'already-settled'
          ? 'already-settled'
          : 'refund',
    response: { ...response, linkStatus: 'paid' },
  };
}

/**
 * Refreshes one Payment Link or direct UPI QR code against Razorpay and
 * settles its booking when it has been paid. Shared by the client status
 * callable, the webhook handler and the periodic reconciliation sweep, so all
 * three paths are idempotent against each other.
 */
async function refreshPaymentLink(
  linkId: string,
  options: {
    remote?: Record<string, any> | null;
    remotePayment?: {
      id: string;
      amount?: number;
      currency?: string;
      method?: string;
    } | null;
    actorUid?: string;
    source: 'payment_link' | 'webhook';
    explicitPaymentId?: string;
  } = { source: 'payment_link' },
): Promise<PaymentLinkRefresh> {
  const linkRef = db
    .collection(RAZORPAY_PAYMENT_LINKS_COLLECTION)
    .doc(linkId);
  const linkSnapshot = await linkRef.get();
  if (!linkSnapshot.exists) return { kind: 'missing' };
  const link = linkSnapshot.data() as Record<string, any>;
  const requestId = String(link.requestId || '').trim();

  // A settled link is terminal: answer every later check from the stored
  // verification result instead of settling (or refunding) the same payment
  // again.
  const storedSettlement =
    link.settlement && typeof link.settlement === 'object'
      ? (link.settlement as Record<string, any>)
      : null;
  if (storedSettlement) {
    const storedStatus = String(storedSettlement.status || '');
    const settlementStatus: 'verified' | 'refunded' | 'refund_pending' =
      storedStatus === 'verified' ||
      storedStatus === 'refunded' ||
      storedStatus === 'refund_pending'
        ? storedStatus
        : storedSettlement.bookingConfirmed === true
          ? 'verified'
          : 'refund_pending';
    const response = { ...storedSettlement, linkStatus: 'paid' };
    return {
      kind: 'settled',
      linkStatus: 'paid',
      settlementStatus,
      outcome:
        settlementStatus === 'verified'
          ? storedSettlement.alreadySettled === true
            ? 'already-settled'
            : 'settled'
          : 'refund',
      response,
    };
  }

  const isQr = String(link.kind || '') === 'qr';
  let remote: Record<string, any> | null = options.remote || null;
  if (!remote) {
    remote = isQr
      ? ((await fetchRazorpayQrCode(linkId)) as unknown as Record<string, any>)
      : ((await fetchRazorpayPaymentLink(
          linkId,
        )) as unknown as Record<string, any>);
  }

  if (isQr) {
    const qrRemote = remote as Record<string, any>;
    const qrStatus = String(qrRemote?.status || '').toLowerCase();
    const closeReason = String(qrRemote?.close_reason || '').toLowerCase();
    const explicitPaymentId = String(options.explicitPaymentId || '').trim();
    const paymentsCount = Number(qrRemote?.payments_count_received);
    const amountReceived = Number(qrRemote?.payments_amount_received);
    const countsUnknown =
      qrRemote?.payments_count_received === undefined &&
      qrRemote?.payments_amount_received === undefined;
    const paidHint =
      Boolean(explicitPaymentId) ||
      (Number.isFinite(paymentsCount) && paymentsCount > 0) ||
      (Number.isFinite(amountReceived) && amountReceived > 0) ||
      closeReason === 'paid';

    let picked: RazorpayQrPayment | null = null;
    if (paidHint || countsUnknown) {
      let payments: RazorpayQrPayment[] | null = null;
      try {
        payments = await fetchRazorpayQrPayments(linkId);
      } catch (error) {
        // A verified webhook already names the captured payment, so a failed
        // payments fetch must not block the settlement.
        if (!(explicitPaymentId && options.remote)) throw error;
        console.error(
          'Could not fetch the paid Razorpay UPI QR payments:',
          error,
        );
      }
      if (payments) {
        picked = pickCapturedQrPayment(
          payments,
          Number(link.amountPaise),
          explicitPaymentId,
        );
      }
    }

    // The qr_code.credited webhook can beat the payments list; trust its
    // captured payment only when the signed webhook amount matches the QR.
    const webhookPayment = options.remotePayment;
    if (
      !picked &&
      webhookPayment &&
      explicitPaymentId &&
      String(webhookPayment.id || '') === explicitPaymentId &&
      Number(webhookPayment.amount) === Number(link.amountPaise) &&
      String(webhookPayment.currency || PAYMENT_CURRENCY).toUpperCase() ===
        String(link.currency || PAYMENT_CURRENCY).toUpperCase()
    ) {
      picked = {
        id: explicitPaymentId,
        amount: Number(webhookPayment.amount),
        currency: String(webhookPayment.currency || PAYMENT_CURRENCY),
        status: 'captured',
        method: String(webhookPayment.method || 'upi'),
      };
    }

    if (picked && picked.id) {
      return settlePaidPaymentLink({
        linkId,
        linkRef,
        link,
        requestId,
        orderId: qrSettlementOrderId(linkId),
        paymentId: String(picked.id),
        pickedAmount: Number(picked.amount),
        providerMethod: String(picked.method || 'upi'),
        source: options.source,
        actorUid: options.actorUid,
      });
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const closeBy = Number(qrRemote?.close_by || 0);
    const storedExpiresAt = timestampMillis(link.expiresAt);
    const expiredByTime =
      (closeBy > 0 && closeBy <= nowSeconds) ||
      (storedExpiresAt !== null && storedExpiresAt <= Date.now());

    if (qrStatus === 'closed') {
      // A single-use QR closes because it was paid; if the payment is not
      // visible yet a later poll, webhook or reconciliation settles it.
      if (
        closeReason === 'paid' ||
        (Number.isFinite(paymentsCount) && paymentsCount > 0)
      ) {
        return { kind: 'pending', expiresAt: timestampToIso(link.expiresAt) };
      }
      if (closeReason === 'on_demand') {
        await linkRef.set(
          {
            status: 'cancelled',
            updatedAt: firestore.FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
        return { kind: 'cancelled' };
      }
      await linkRef.set(
        {
          status: 'expired',
          updatedAt: firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      return { kind: 'expired' };
    }
    if (expiredByTime) {
      await linkRef.set(
        {
          status: 'expired',
          updatedAt: firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      return { kind: 'expired' };
    }
    return { kind: 'pending', expiresAt: timestampToIso(link.expiresAt) };
  }

  const remoteStatus = String(remote?.status || '').toLowerCase();

  if (remoteStatus === 'paid') {
    let orderId = String(remote?.order_id || '').trim();
    let picked = pickCapturedLinkPayment(
      (remote?.payments as RazorpayPaymentLinkPayment[]) || null,
      Number(link.amountPaise),
      options.explicitPaymentId,
    );
    // The `payment_link.paid` webhook payload does not include the link's
    // `payments` array, so fetch the complete link once before settling.
    if (!orderId || !picked || !picked.payment_id) {
      // The `payment_link.paid` webhook payload is the only remote link which
      // may lack the `payments` array; for an already fetched link a missing
      // payment simply means Razorpay has not attached it yet.
      if (options.remote) {
        try {
          const full = await fetchRazorpayPaymentLink(linkId);
          if (full && String(full.status || '').toLowerCase() === 'paid') {
            remote = full as unknown as Record<string, any>;
            orderId = String(full.order_id || orderId).trim();
            const fetchedPicked = pickCapturedLinkPayment(
              full.payments || null,
              Number(link.amountPaise),
              options.explicitPaymentId,
            );
            if (fetchedPicked) picked = fetchedPicked;
          }
        } catch (error) {
          // The `payment_link.paid` webhook already carries the payment id, so
          // a failed detail fetch must not block the settlement.
          if (!(options.explicitPaymentId && orderId)) throw error;
          console.error(
            'Could not fetch the paid Razorpay payment link details:',
            error,
          );
        }
      }
    }

    const paymentId = String(
      options.explicitPaymentId || picked?.payment_id || '',
    ).trim();
    if (!orderId || !paymentId) {
      console.error(
        'A paid Razorpay payment link is missing its order or payment id:',
        linkId,
      );
      return { kind: 'pending', expiresAt: timestampToIso(link.expiresAt) };
    }
    return settlePaidPaymentLink({
      linkId,
      linkRef,
      link,
      requestId,
      orderId,
      paymentId,
      pickedAmount: Number(picked?.amount),
      providerMethod: String(picked?.method || '').trim(),
      source: options.source,
      actorUid: options.actorUid,
    });
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const expireBy = Number(remote.expire_by || 0);
  const storedExpiresAt = timestampMillis(link.expiresAt);
  const expiredByTime =
    (expireBy > 0 && expireBy <= nowSeconds) ||
    (storedExpiresAt !== null && storedExpiresAt <= Date.now());

  if (remoteStatus === 'cancelled') {
    await linkRef.set(
      {
        status: 'cancelled',
        updatedAt: firestore.FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    return { kind: 'cancelled' };
  }
  if (remoteStatus === 'expired' || (remoteStatus === 'created' && expiredByTime)) {
    await linkRef.set(
      {
        status: 'expired',
        updatedAt: firestore.FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    return { kind: 'expired' };
  }
  return { kind: 'pending', expiresAt: timestampToIso(link.expiresAt) };
}

function paymentLinkResponse(
  link: Record<string, any>,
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
    paymentLinkId: String(link.linkId || '').trim(),
    shortUrl: String(link.shortUrl || '').trim(),
    paymentMode: String(link.kind || '') === 'qr' ? 'upi_qr' : 'payment_link',
    referenceId: String(link.referenceId || '').trim(),
    amountPaise: ctx.amount * 100,
    name: PAYMENT_BUSINESS_NAME,
    description: `DormDost platform fee (${ctx.percentage}% of rent)`,
    expiresAt: timestampToIso(link.expiresAt),
    message: '',
  };
}

/** Cancels a link we created but could not use. Never throws. */
async function cancelPaymentLinkQuietly(linkId: string): Promise<void> {
  try {
    await cancelRazorpayPaymentLinkApi(linkId);
  } catch (error) {
    console.error('Could not cancel an unused Razorpay payment link:', error);
  }
}

type PaymentLinkPlan =
  | { kind: 'already-settled' }
  | { kind: 'auto-closed'; request: Record<string, any> }
  | {
      kind: 'waived';
      context: PayableContext;
      autoClosedRequests: Record<string, any>[];
    }
  | { kind: 'not-payer'; context: PayableContext }
  | { kind: 'reused'; link: Record<string, any>; context: PayableContext }
  | { kind: 'create'; context: PayableContext };

type PaymentLinkCommitPlan =
  | { kind: 'already-settled' }
  | { kind: 'auto-closed'; request: Record<string, any> }
  | {
      kind: 'waived';
      context: PayableContext;
      autoClosedRequests: Record<string, any>[];
    }
  | { kind: 'not-payer'; context: PayableContext }
  | { kind: 'terms-changed' }
  | { kind: 'reused'; link: Record<string, any>; context: PayableContext }
  | { kind: 'committed'; link: Record<string, any>; context: PayableContext };

/**
 * Creates (or reuses) a payment QR for the platform fee of a booking.
 *
 * It first asks Razorpay for a direct UPI QR Code (`upi_qr`), whose
 * `upi://pay?...` intent is returned in `shortUrl` so the app renders a QR
 * that opens the UPI app's pay screen. Razorpay enables QR Codes on demand;
 * when the account does not have it yet (or the QR cannot be decoded), the
 * callable falls back to a Payment Link with the same automatic settlement.
 */
export const createRazorpayPaymentLink = callableHttps.onCall(
  async (data, context) => {
    if (!context.auth) {
      throw new functions.https.HttpsError(
        'unauthenticated',
        'Please sign in first',
      );
    }

    const callerUid = context.auth.uid;
    const requestId = String(
      data?.joinRequestId || data?.requestId || '',
    ).trim();
    if (!requestId) {
      throw new functions.https.HttpsError(
        'invalid-argument',
        'Missing booking request',
      );
    }

    const inspectionInput = await buildPaymentInspectionInput(
      requestId,
      callerUid,
    );
    const credentials = readRazorpayCredentials();

    const plan = await db.runTransaction<PaymentLinkPlan>(
      async (transaction) => {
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
        if (ctx.reusablePaymentLink) {
          if (
            ctx.payment &&
            String(ctx.payment.status || '') !== 'pending'
          ) {
            transaction.set(
              ctx.paymentRef,
              {
                status: 'pending',
                updatedAt: firestore.FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          }
          if (String(ctx.request.advancePaymentStatus || '') !== 'pending') {
            transaction.update(ctx.requestRef, {
              advancePaymentStatus: 'pending',
              updatedAt: firestore.FieldValue.serverTimestamp(),
            });
          }
          return {
            kind: 'reused',
            link: {
              linkId: ctx.reusablePaymentLink.linkId,
              ...ctx.reusablePaymentLink.data,
            },
            context: ctx,
          };
        }
        return { kind: 'create', context: ctx };
      },
    );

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
      return paymentLinkResponse(plan.link, plan.context);
    }

    // The Razorpay QR code / Payment Link is created outside Firestore (the
    // API call must not run inside a transaction). The commit below
    // re-validates the request and closes/cancels the payment request again
    // if it cannot be used.
    const ctx = plan.context;
    const amountPaise = ctx.amount * 100;
    const referenceId = buildPaymentLinkReference(ctx.requestId);
    const expireBy =
      Math.floor(Date.now() / 1000) + PAYMENT_LINK_TTL_SECONDS;
    const description = `DormDost platform fee (${ctx.percentage}% of rent)`;

    let created: {
      kind: 'qr' | 'payment_link';
      id: string;
      shortUrl: string;
      expireBy: number;
      imageUrl: string | null;
    } | null = null;

    // Prefer a direct UPI QR Code (upi://pay?...): scanning it opens the UPI
    // app's pay screen for exactly this fee, with no Razorpay page in
    // between. QR Codes is an on-demand Razorpay feature, so an account
    // without it (or an undecodable QR image) falls back to a Payment Link.
    try {
      const qr = await createDirectUpiQrPayment({
        amountPaise,
        description,
        expireBy,
        requestId: ctx.requestId,
        referenceId,
      });
      created = {
        kind: 'qr',
        id: qr.id,
        shortUrl: qr.shortUrl,
        expireBy: qr.expiresAtSeconds,
        imageUrl: qr.imageUrl,
      };
    } catch (qrError) {
      if (qrError instanceof RazorpayNotConfiguredError) {
        throw new functions.https.HttpsError(
          'failed-precondition',
          'Online payments are not available right now. Please try again later.',
        );
      }
      console.warn(
        'Direct UPI QR code is unavailable; falling back to a Razorpay payment link:',
        qrError instanceof Error ? qrError.message : qrError,
      );

      let link: RazorpayPaymentLink;
      try {
        link = await createRazorpayPaymentLinkApi({
          amountPaise,
          currency: PAYMENT_CURRENCY,
          referenceId,
          description,
          expireBy,
          customer: {
            name: ctx.callerProfile.name,
            email: ctx.callerProfile.email,
            contact: ctx.callerProfile.contact,
          },
          businessName: PAYMENT_BUSINESS_NAME,
          notes: {
            requestId: ctx.requestId,
            purpose: 'platform_fee',
            linkRef: referenceId,
          },
        });
      } catch (error) {
        console.error('Could not create a Razorpay payment link:', error);
        if (error instanceof RazorpayNotConfiguredError) {
          throw new functions.https.HttpsError(
            'failed-precondition',
            'Online payments are not available right now. Please try again later.',
          );
        }
        throw new functions.https.HttpsError(
          'unavailable',
          'Could not create the payment QR code. Please try again.',
        );
      }

      if (
        !link ||
        !link.id ||
        !String(link.short_url || '').trim() ||
        Number(link.amount) !== amountPaise ||
        String(link.currency || '').toUpperCase() !== PAYMENT_CURRENCY
      ) {
        console.error('Razorpay returned an unexpected payment link:', link);
        if (link && link.id && String(link.status || 'created') === 'created') {
          await cancelPaymentLinkQuietly(link.id);
        }
        throw new functions.https.HttpsError(
          'unavailable',
          'Could not create the payment QR code. Please try again.',
        );
      }

      const returnedExpireBy = Number(link.expire_by);
      created = {
        kind: 'payment_link',
        id: link.id,
        shortUrl: String(link.short_url).trim(),
        expireBy:
          Number.isFinite(returnedExpireBy) && returnedExpireBy > 0
            ? returnedExpireBy
            : expireBy,
        imageUrl: null,
      };
    }

    const paymentLinkId = created.id;
    const storedExpireBy = created.expireBy;
    const shortUrl = created.shortUrl;
    const paymentMode = created.kind;
    const createdImageUrl = created.imageUrl;

    const commit = await db.runTransaction<PaymentLinkCommitPlan>(
      async (transaction) => {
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
          return { kind: 'terms-changed' };
        }
        if (fresh.reusablePaymentLink) {
          return {
            kind: 'reused',
            link: {
              linkId: fresh.reusablePaymentLink.linkId,
              ...fresh.reusablePaymentLink.data,
            },
            context: fresh,
          };
        }

        transaction.create(
          db.collection(RAZORPAY_PAYMENT_LINKS_COLLECTION).doc(paymentLinkId),
          {
            linkId: paymentLinkId,
            kind: paymentMode,
            qrCodeId: paymentMode === 'qr' ? paymentLinkId : null,
            imageUrl: createdImageUrl,
            referenceId,
            requestId: fresh.requestId,
            studentId: fresh.studentId,
            ownerId: fresh.ownerId,
            roomId: fresh.roomId,
            amountPaise,
            amount: fresh.amount,
            feePercentage: fresh.percentage,
            payer: fresh.payer,
            currency: PAYMENT_CURRENCY,
            description,
            shortUrl,
            status: 'created',
            expiresAt: firestore.Timestamp.fromMillis(storedExpireBy * 1000),
            orderId: null,
            paymentId: null,
            providerMethod: null,
            settlement: null,
            createdAt: firestore.FieldValue.serverTimestamp(),
            createdBy: callerUid,
            updatedAt: firestore.FieldValue.serverTimestamp(),
          },
        );

        const paymentUpdate: Record<string, any> = {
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
          paymentLinkId,
          updatedAt: firestore.FieldValue.serverTimestamp(),
        };
        if (!fresh.payment) {
          Object.assign(paymentUpdate, {
            razorpayOrderId: null,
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
          });
        }
        transaction.set(fresh.paymentRef, paymentUpdate, { merge: true });

        transaction.update(fresh.requestRef, {
          advancePaymentStatus: 'pending',
          updatedAt: firestore.FieldValue.serverTimestamp(),
        });

        return {
          kind: 'committed',
          link: {
            linkId: paymentLinkId,
            kind: paymentMode,
            imageUrl: createdImageUrl,
            shortUrl,
            referenceId,
            expiresAt: firestore.Timestamp.fromMillis(storedExpireBy * 1000),
          },
          context: fresh,
        };
      },
    );

    if (commit.kind === 'auto-closed') {
      await cancelCreatedPaymentQuietly(paymentLinkId, created.kind);
      await notifyAutoClosedRequests([commit.request], 'timeout');
      throw new functions.https.HttpsError(
        'failed-precondition',
        PAYMENT_WINDOW_CLOSED_MESSAGE,
      );
    }
    if (commit.kind === 'already-settled') {
      await cancelCreatedPaymentQuietly(paymentLinkId, created.kind);
      return alreadySettledResponse();
    }
    if (commit.kind === 'not-payer') {
      await cancelCreatedPaymentQuietly(paymentLinkId, created.kind);
      return notPayerResponse(commit.context);
    }
    if (commit.kind === 'terms-changed') {
      await cancelCreatedPaymentQuietly(paymentLinkId, created.kind);
      throw new functions.https.HttpsError(
        'failed-precondition',
        'The platform fee for this booking changed. Please try again.',
      );
    }
    if (commit.kind === 'waived') {
      await cancelCreatedPaymentQuietly(paymentLinkId, created.kind);
      if (commit.autoClosedRequests.length > 0) {
        await notifyAutoClosedRequests(commit.autoClosedRequests, 'roomTaken');
      }
      await notifyBookingConfirmed(commit.context, 0, true);
      return waivedResponse(commit.context);
    }
    if (commit.kind === 'reused') {
      await cancelCreatedPaymentQuietly(paymentLinkId, created.kind);
      return paymentLinkResponse(commit.link, commit.context);
    }

    return paymentLinkResponse(commit.link, commit.context);
  },
);

/**
 * Checks the status of a Payment Link (QR code) for the booking.
 *
 * The app polls this while the QR code is on screen. When Razorpay reports
 * the link as paid, the booking is settled automatically through the same
 * transaction as Checkout payments — there is no administrator step.
 */
export const checkRazorpayPaymentLink = callableHttps.onCall(
  async (data, context) => {
    if (!context.auth) {
      throw new functions.https.HttpsError(
        'unauthenticated',
        'Please sign in first',
      );
    }
    const callerUid = context.auth.uid;
    const requestId = String(
      data?.requestId || data?.joinRequestId || '',
    ).trim();
    const linkId = String(data?.linkId || data?.paymentLinkId || '').trim();
    if (!requestId || !linkId) {
      throw new functions.https.HttpsError(
        'invalid-argument',
        'Missing payment details',
      );
    }

    // The live account check and the stored link read are independent;
    // starting them together removes one round-trip while the account error
    // keeps its precedence.
    const [accountOutcome, linkOutcome] = await Promise.allSettled([
      assertActiveAccount(callerUid),
      db.collection(RAZORPAY_PAYMENT_LINKS_COLLECTION).doc(linkId).get(),
    ]);
    if (accountOutcome.status === 'rejected') throw accountOutcome.reason;
    if (linkOutcome.status === 'rejected') throw linkOutcome.reason;
    const linkSnapshot = linkOutcome.value;
    if (!linkSnapshot.exists) {
      throw new functions.https.HttpsError(
        'not-found',
        'This payment QR code is no longer valid.',
      );
    }
    const link = linkSnapshot.data() as Record<string, any>;
    if (String(link.requestId || '') !== requestId) {
      throw new functions.https.HttpsError(
        'failed-precondition',
        'That payment QR code does not belong to this booking.',
      );
    }
    if (
      callerUid !== String(link.studentId || '') &&
      callerUid !== String(link.ownerId || '')
    ) {
      throw new functions.https.HttpsError(
        'permission-denied',
        'This payment belongs to somebody else.',
      );
    }

    const credentials = readRazorpayCredentials();
    if (!credentials) {
      console.error('Razorpay credentials are not configured');
      throw new functions.https.HttpsError(
        'failed-precondition',
        'Online payments are not available right now. Please try again later.',
      );
    }

    let refresh: PaymentLinkRefresh;
    try {
      refresh = await refreshPaymentLink(linkId, {
        actorUid: callerUid,
        source: 'payment_link',
      });
    } catch (error) {
      console.error('Could not check the Razorpay payment link:', error);
      if (error instanceof RazorpayNotConfiguredError) {
        throw new functions.https.HttpsError(
          'failed-precondition',
          'Online payments are not available right now. Please try again later.',
        );
      }
      throw new functions.https.HttpsError(
        'unavailable',
        'We could not check the payment status. Please try again.',
      );
    }

    if (refresh.kind === 'missing') {
      throw new functions.https.HttpsError(
        'not-found',
        'This payment QR code is no longer valid.',
      );
    }

    const base = {
      success: false,
      bookingConfirmed: false,
      alreadySettled: false,
      amount: Number(link.amount || 0),
      currency: PAYMENT_CURRENCY,
      invoiceId: null as string | null,
      refundId: null as string | null,
    };

    if (refresh.kind === 'settled') {
      return refresh.response;
    }
    if (refresh.kind === 'expired') {
      return {
        ...base,
        status: 'expired',
        linkStatus: 'expired',
        message: 'This QR code has expired. Generate a new QR code to pay.',
      };
    }
    if (refresh.kind === 'cancelled') {
      return {
        ...base,
        status: 'cancelled',
        linkStatus: 'cancelled',
        message: 'This payment QR code was cancelled. Generate a new QR code to pay.',
      };
    }
    return {
      ...base,
      status: 'pending',
      linkStatus: 'created',
      expiresAt: refresh.expiresAt,
      message: '',
    };
  },
);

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

  // The live account check and the stored order read are independent.
  // Starting them together removes one round-trip while every validation
  // below keeps its exact order and error precedence.
  const orderRef = db.collection(RAZORPAY_ORDERS_COLLECTION).doc(orderId);
  const [accountOutcome, orderOutcome] = await Promise.allSettled([
    assertActiveAccount(callerUid),
    orderRef.get(),
  ]);
  if (accountOutcome.status === 'rejected') throw accountOutcome.reason;
  if (orderOutcome.status === 'rejected') throw orderOutcome.reason;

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

  const orderSnapshot = orderOutcome.value;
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
  // checked above; the other party is checked here. The peer verification
  // and the Razorpay payment lookup are independent, so they run together
  // while the peer error keeps its precedence.
  const peerUid = callerUid === studentId ? ownerId : studentId;
  const [peerOutcome, paymentOutcome] = await Promise.allSettled([
    peerUid ? readLiveParticipantProfile(peerUid) : Promise.resolve(null),
    fetchRazorpayPayment(paymentId),
  ]);
  if (peerOutcome.status === 'rejected') throw peerOutcome.reason;

  let payment: RazorpayPayment;
  if (paymentOutcome.status === 'rejected') {
    const error = paymentOutcome.reason;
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
  payment = paymentOutcome.value;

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

/**
 * Records the settlement of a Payment Link payment which arrived through the
 * generic `payment.captured` / `order.paid` webhook. The first outcome is
 * kept, so a duplicate webhook cannot overwrite the verification result the
 * app already polls.
 */
async function recordLinkSettlementFromWebhook(
  linkId: string,
  orderId: string,
  paymentId: string,
  providerMethod: string,
  result: SettlementResult,
): Promise<void> {
  const linkRef = db
    .collection(RAZORPAY_PAYMENT_LINKS_COLLECTION)
    .doc(linkId);
  const snapshot = await linkRef.get();
  if (!snapshot.exists) return;
  const link = snapshot.data() as Record<string, any>;
  const existing =
    link.settlement && typeof link.settlement === 'object'
      ? (link.settlement as Record<string, any>)
      : null;
  const update: Record<string, any> = {
    status: 'paid',
    orderId,
    paymentId,
    providerMethod: providerMethod || null,
    updatedAt: firestore.FieldValue.serverTimestamp(),
  };
  if (!existing) {
    update.settlement = settlementResponse(
      result,
      String(link.requestId || ''),
    );
    update.settlementOutcome = result.kind;
    update.settledAt = firestore.FieldValue.serverTimestamp();
  }
  await linkRef.set(update, { merge: true });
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
    if (!paymentId || !Number.isFinite(amount) || amount <= 0) {
      return { handled: false, reason: 'incomplete_payment' };
    }
    if (paymentStatus && paymentStatus !== 'captured') {
      return { handled: false, reason: `payment_status_${paymentStatus}` };
    }

    const providerMethod = String(paymentEntity.method || '').trim();

    // Direct UPI QR payments have no Razorpay order (`order_id` is null).
    // Recover the QR link from the notes copied from the QR code, or fetch
    // the payment when the webhook payload omitted them.
    if (!orderId) {
      const notesSource =
        paymentEntity.notes &&
        typeof paymentEntity.notes === 'object' &&
        !Array.isArray(paymentEntity.notes)
          ? (paymentEntity.notes as Record<string, any>)
          : {};
      let notes = notesSource;
      if (!notes.linkRef && !notes.requestId) {
        try {
          const fetched = await fetchRazorpayPayment(paymentId);
          if (fetched && fetched.notes && typeof fetched.notes === 'object') {
            notes = fetched.notes as Record<string, any>;
          }
        } catch (error) {
          console.error(
            'Could not fetch the Razorpay QR payment details:',
            error,
          );
        }
      }
      const matchedQrId = await findWebhookPaymentLink({
        orderId: '',
        amountPaise: amount,
        currency,
        receiptHint: '',
        linkRefHint: String(notes.linkRef || '').trim(),
        requestIdHint: String(notes.requestId || '').trim(),
        linkKind: 'qr',
      });
      if (!matchedQrId) {
        return { handled: false, reason: 'incomplete_payment' };
      }
      const refresh = await refreshPaymentLink(matchedQrId, {
        explicitPaymentId: paymentId,
        remotePayment: {
          id: paymentId,
          amount,
          currency,
          method: providerMethod,
        },
        source: 'webhook',
      });
      return {
        handled: true,
        outcome: refresh.kind === 'settled' ? refresh.outcome : refresh.kind,
      };
    }

    // A Payment Link payment creates an internal Razorpay order. If the
    // webhook beats the app's status poll, the link's order mapping does not
    // exist yet; map it back to the link before settling so the payment is
    // not mistaken for an unknown order and refunded.
    let linkId: string | null = null;
    const existingOrder = await db
      .collection(RAZORPAY_ORDERS_COLLECTION)
      .doc(orderId)
      .get();
    if (existingOrder.exists) {
      linkId = String(existingOrder.get('linkId') || '').trim() || null;
    } else {
      const notesSource =
        orderEntity?.notes && typeof orderEntity.notes === 'object'
          ? orderEntity.notes
          : paymentEntity.notes && typeof paymentEntity.notes === 'object'
            ? paymentEntity.notes
            : {};
      const notes = notesSource as Record<string, any>;
      const matchedLinkId = await findWebhookPaymentLink({
        orderId,
        amountPaise: amount,
        currency,
        receiptHint: String(orderEntity?.receipt || '').trim(),
        linkRefHint: String(notes.linkRef || '').trim(),
        requestIdHint: String(notes.requestId || '').trim(),
      });
      if (
        matchedLinkId &&
        (await materializePaymentLinkOrder(orderId, matchedLinkId))
      ) {
        linkId = matchedLinkId;
      }
    }

    const result = await settleCapturedPayment({
      paymentId,
      orderId,
      amountPaise: amount,
      currency,
      source: 'webhook',
      providerMethod,
    });
    if (linkId) {
      await recordLinkSettlementFromWebhook(
        linkId,
        orderId,
        paymentId,
        providerMethod,
        result,
      );
    }
    return { handled: true, outcome: result.kind };
  }

  if (eventName === 'qr_code.credited') {
    const qrEntity = payload?.qr_code?.entity;
    const paymentEntity = payload?.payment?.entity;
    if (!qrEntity || typeof qrEntity !== 'object') {
      return { handled: false, reason: 'no_qr_code_entity' };
    }
    const qrId = String(qrEntity.id || '').trim();
    const paymentId = String(paymentEntity?.id || '').trim();
    if (!qrId || !paymentId) {
      return { handled: false, reason: 'incomplete_qr_payment' };
    }
    const paymentStatus = String(paymentEntity?.status || '')
      .trim()
      .toLowerCase();
    if (paymentStatus && paymentStatus !== 'captured') {
      return { handled: false, reason: `payment_status_${paymentStatus}` };
    }
    const linkRef = db
      .collection(RAZORPAY_PAYMENT_LINKS_COLLECTION)
      .doc(qrId);
    const linkSnapshot = await linkRef.get();
    if (!linkSnapshot.exists) {
      return { handled: false, reason: 'unknown_qr_code' };
    }
    const storedSettlement = linkSnapshot.get('settlement');
    const hadSettlement =
      storedSettlement !== null && typeof storedSettlement === 'object';
    const refresh = await refreshPaymentLink(qrId, {
      remote: qrEntity as Record<string, any>,
      remotePayment: {
        id: paymentId,
        amount: Number(paymentEntity?.amount),
        currency: String(paymentEntity?.currency || PAYMENT_CURRENCY),
        method: String(paymentEntity?.method || 'upi'),
      },
      explicitPaymentId: paymentId,
      source: 'webhook',
    });
    return {
      handled: true,
      outcome:
        refresh.kind === 'settled'
          ? hadSettlement &&
            (refresh.outcome === 'settled' ||
              refresh.outcome === 'already-settled')
            ? 'already-settled'
            : refresh.outcome
          : refresh.kind,
    };
  }

  if (
    eventName === 'payment_link.paid' ||
    eventName === 'payment_link.cancelled' ||
    eventName === 'payment_link.expired'
  ) {
    const linkEntity = payload?.payment_link?.entity;
    if (!linkEntity || typeof linkEntity !== 'object') {
      return { handled: false, reason: 'no_payment_link_entity' };
    }
    const linkId = String(linkEntity.id || '').trim();
    if (!linkId) {
      return { handled: false, reason: 'incomplete_payment_link' };
    }
    const linkRef = db
      .collection(RAZORPAY_PAYMENT_LINKS_COLLECTION)
      .doc(linkId);
    const linkSnapshot = await linkRef.get();
    if (!linkSnapshot.exists) {
      return { handled: false, reason: 'unknown_payment_link' };
    }
    if (eventName !== 'payment_link.paid') {
      const existing = linkSnapshot.data() as Record<string, any>;
      if (String(existing.status || '') === 'paid' || existing.settlement) {
        return { handled: true, outcome: 'already_paid' };
      }
      const status =
        eventName === 'payment_link.cancelled' ? 'cancelled' : 'expired';
      await linkRef.set(
        {
          status,
          updatedAt: firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      return { handled: true, outcome: status };
    }
    const paymentEntity = payload?.payment?.entity;
    const explicitPaymentId = String(paymentEntity?.id || '').trim();
    const storedSettlement = linkSnapshot.get('settlement');
    const hadSettlement =
      storedSettlement !== null && typeof storedSettlement === 'object';
    const refresh = await refreshPaymentLink(linkId, {
      remote: linkEntity,
      explicitPaymentId: explicitPaymentId || undefined,
      source: 'webhook',
    });
    return {
      handled: true,
      outcome:
        refresh.kind === 'settled'
          ? hadSettlement &&
            (refresh.outcome === 'settled' ||
              refresh.outcome === 'already-settled')
            ? 'already-settled'
            : refresh.outcome
          : refresh.kind,
    };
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
 *  - `payment.captured` and `order.paid` settle (or refund) the payment
 *    (including the internal order of a paid Payment Link and direct UPI QR
 *    payments, which carry no order id),
 *  - `qr_code.credited` settles a direct UPI QR payment,
 *  - `payment_link.paid` settles a Payment Link payment,
 *  - `payment_link.expired` / `payment_link.cancelled` close the link record,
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

/**
 * Reconciles open Payment Links (QR codes) with Razorpay.
 *
 * The app polls a link while its QR code is on screen and Razorpay sends
 * webhooks for paid links, but a payer can also scan the QR, close the app
 * and pay from another device. This sweep makes sure such a payment still
 * settles the booking automatically, and closes links which have expired.
 */
export const reconcileRazorpayPaymentLinks = functions.pubsub
  .schedule('every 5 minutes')
  .onRun(async () => {
    if (!readRazorpayCredentials()) {
      console.log('Razorpay payment link reconciliation skipped: not configured');
      return { checked: 0, settled: 0, closed: 0 };
    }
    const snapshot = await db
      .collection(RAZORPAY_PAYMENT_LINKS_COLLECTION)
      .where('status', '==', 'created')
      .limit(50)
      .get();
    let settled = 0;
    let closed = 0;
    for (const doc of snapshot.docs) {
      try {
        const refresh = await refreshPaymentLink(doc.id, {
          source: 'payment_link',
        });
        if (refresh.kind === 'settled') settled += 1;
        if (refresh.kind === 'expired' || refresh.kind === 'cancelled') {
          closed += 1;
        }
      } catch (error) {
        console.error(
          `Could not reconcile Razorpay payment link ${doc.id}:`,
          error,
        );
      }
    }
    console.log(
      `Razorpay payment link reconciliation: checked ${snapshot.size}, settled ${settled}, closed ${closed}`,
    );
    return { checked: snapshot.size, settled, closed };
  });
