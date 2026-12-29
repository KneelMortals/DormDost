import * as firestore from 'firebase-admin/firestore';
import * as functions from 'firebase-functions/v1';

// Creates the default Firebase app before this module opens Firestore —
// see the comment in `./firebase.ts`.
import './firebase';

import {
  ACTIVE_BOOKING_STATUSES,
  hasValidBookingParties,
} from './bookingAccess';
import {
  isValidMonthlyRent,
  readRoomCapacityState,
} from './roomValidation';

const db = firestore.getFirestore();

/**
 * Booking activation.
 *
 * "Activating" a booking means three things happen together:
 *
 *  1. the join request moves to `adminReviewed` — that is the state that
 *     makes it a *joined room*,
 *  2. the commission invoice is created, and
 *  3. the room takes the new tenant into account.
 *
 * They used to happen in two different places — a client-side transaction in
 * the admin app and a cloud function for the payment — and the two copies
 * drifted apart. They now live here, so there is exactly one definition of
 * "the booking is active".
 */

/** The prefix of a commission invoice id. */
export const INVOICE_PREFIX = 'INV-';

/**
 * Whether a request status represents an active booking.
 *
 * `admin_reviewed` is the legacy spelling of `adminReviewed`. Both mean
 * that the student has a joined room and that the occupancy counter already
 * includes the tenant.
 */
export function isActiveBookingStatus(status: string): boolean {
  return ACTIVE_BOOKING_STATUSES.indexOf(status) >= 0;
}

/** The join request, as far as the activation needs it. */
export interface ActivatableRequest {
  requestId: string;
  roomId: string;
  ownerId: string;
  studentId: string;
  monthlyRentAtJoin: number;
  commissionPercentageAtJoin: number;
  status: string;
  [key: string]: any;
}

/** How a booking is activated. */
export interface ActivationOptions {
  /** The commission percentage that is recorded on the booking. */
  commissionPercentage: number;
  /** Whether the platform cut has been taken (it is taken **once**). */
  platformCutTaken: boolean;
  /** Whether the advance has been paid. */
  advancePaid: boolean;
  /** The state of the payment record (`verified`, `pending`, …). */
  advancePaymentStatus: string;
  /** The amount that was charged. */
  advanceAmount: number;
  /** The payment reference (Razorpay payment id, or `waived`). */
  advancePaymentReference?: string | null;
  /** How the payment was made (`razorpay`, `waived`, …). */
  advancePaymentMethod?: string | null;
  /** Legacy UPI field kept for old documents; Razorpay stores null. */
  advanceUpiTransactionId?: string | null;
  /** When the payment was made — `null` leaves the old value alone. */
  paidAt?: firestore.FieldValue | null;
}

/**
 * The commission for a monthly rent.
 *
 * Rounded to whole rupees — the same rounding the client uses, so the
 * invoice, the payment and the screen always agree.
 */
export function commissionFor(monthlyRent: number, percentage: number): number {
  return Math.round((monthlyRent * percentage) / 100);
}

/**
 * The status a room has after its occupancy changed.
 *
 * An **inactive** listing stays inactive.
 *
 * The owner took the listing off the market on purpose, and neither a
 * booking that starts nor a booking that ends may put it back into the
 * search. The old code wrote `available` (or `occupied`) unconditionally —
 * so rolling back a payment quietly republished a listing the owner had
 * deactivated, and a student could book a room that was not on the market.
 */
export function roomStatusAfterOccupancyChange(
  currentStatus: string,
  occupancy: number,
  currentOccupancy: number,
): string {
  if (currentStatus === 'inactive') return 'inactive';
  return currentOccupancy >= occupancy ? 'occupied' : 'available';
}

/**
 * Where the writes of the activation go.
 *
 * Both a **batch** and a **transaction** can do this — and the difference
 * matters: a transaction re-reads the documents it writes and fails if
 * somebody else changed them in the meantime. That is what makes the
 * activation safe against a cancellation that happens at the same moment.
 */
export interface BookingWriter {
  set(
    ref: firestore.DocumentReference,
    data: firestore.DocumentData,
    options?: firestore.SetOptions,
  ): void;
  update(
    ref: firestore.DocumentReference,
    data: firestore.UpdateData<firestore.DocumentData>,
  ): void;
}

/**
 * The result of an activation.
 */
export interface ActivationResult {
  /** The id of the commission invoice that was created. */
  invoiceId: string;
  /**
   * Whether the room was **full**.
   *
   * The activation is refused in that case — a room with one slot cannot
   * take a second tenant. The caller has to abort the transaction (and
   * tell the user why).
   */
  roomFull: boolean;
}

/**
 * Adds the activation of a booking to [writer].
 *
 * The room document is read **before** the writes are committed (a batch
 * cannot read), so the occupancy is correct.
 *
 * [roomSnapshot] may be handed in when the caller already read the room —
 * a transaction has to read **everything** before it writes anything, and
 * it must not read the room a second time (a second read would return the
 * version the transaction already holds).
 */
export async function addBookingActivation(
  writer: BookingWriter,
  request: ActivatableRequest,
  options: ActivationOptions,
  roomSnapshot?: firestore.DocumentSnapshot | null,
  invoiceSnapshot?: firestore.DocumentSnapshot | null,
): Promise<ActivationResult> {
  if (!isValidMonthlyRent(request.monthlyRentAtJoin)) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'The agreed rent for this booking is not valid',
    );
  }
  if (
    !Number.isFinite(options.commissionPercentage) ||
    options.commissionPercentage < 0 ||
    options.commissionPercentage > 100
  ) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'The booking commission percentage is not valid',
    );
  }

  const invoiceId = `${INVOICE_PREFIX}${request.requestId}`;
  const commissionAmount = commissionFor(
    request.monthlyRentAtJoin,
    options.commissionPercentage,
  );

  // -----------------------------------------------------------------------
  // Read everything **before** the first write.
  //
  // Firestore transactions require all reads to happen before all writes.
  // The old helper wrote the invoice and the request first and only then
  // read the room, which made the transaction invalid (and could leave the
  // request active without a room when the read failed).
  // -----------------------------------------------------------------------
  const room =
    roomSnapshot !== undefined
      ? roomSnapshot
      : await db.collection('rooms').doc(request.roomId).get();
  const invoice =
    invoiceSnapshot !== undefined
      ? invoiceSnapshot
      : await db
          .collection('commissionInvoices')
          .doc(invoiceId)
          .get();

  if (!room || !room.exists) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'That room no longer exists',
    );
  }

  const roomData = room.data() || {};
  const ownerId = String(request.ownerId || '');
  if (!hasValidBookingParties(request)) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'This booking does not have a valid student tenant.',
    );
  }
  if (String(roomData.ownerId || '') !== ownerId) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'The room owner does not match this booking request.',
    );
  }

  const capacityState = readRoomCapacityState(roomData);
  if (!capacityState) {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'That room has an invalid capacity or occupancy',
    );
  }
  const { capacity: occupancy, currentOccupancy } = capacityState;

  // `admin_reviewed` is the legacy spelling of the active state. It is
  // treated as active as well, so repairing an old document cannot count
  // the tenant a second time.
  const wasAlreadyActive = isActiveBookingStatus(request.status);

  // -----------------------------------------------------------------------
  // The room has to have a **free slot**.
  //
  // A full room aborts the transaction before any write happens. The caller
  // turns this into the user-facing error.
  // -----------------------------------------------------------------------
  if (!wasAlreadyActive && currentOccupancy >= occupancy) {
    return { invoiceId, roomFull: true };
  }

  // -----------------------------------------------------------------------
  // The invoice.
  //
  // An already active booking must not have its invoice overwritten: an
  // admin may have marked the invoice as paid after the activation. A
  // missing invoice for a legacy active request is left alone; a later
  // repair/migration can create it without changing the booking state.
  //
  // The platform fee is settled before the booking is activated: a verified
  // activation (a captured Razorpay payment or a waived 0% fee) writes the
  // invoice as **paid** immediately, so the owner never has to wait for an
  // admin to mark it paid. Only a legacy/non-paid activation leaves the
  // invoice pending.
  // -----------------------------------------------------------------------
  const paymentSettled =
    options.advancePaymentStatus === 'verified' &&
    (options.advancePaid === true ||
      options.advancePaymentMethod === 'waived');
  if (!wasAlreadyActive && (!invoice || !invoice.exists)) {
    const waived = options.advancePaymentMethod === 'waived';
    const invoiceData: Record<string, any> = {
      invoiceId,
      roomId: request.roomId,
      ownerId: request.ownerId,
      tenantId: request.studentId,
      joinRequestId: request.requestId,
      monthlyRent: request.monthlyRentAtJoin,
      commissionPercentage: options.commissionPercentage,
      commissionAmount,
      status: paymentSettled ? 'paid' : 'pending',
      createdAt: firestore.FieldValue.serverTimestamp(),
      updatedAt: firestore.FieldValue.serverTimestamp(),
    };
    if (paymentSettled) {
      invoiceData.paidAt =
        options.paidAt ?? firestore.FieldValue.serverTimestamp();
      invoiceData.paymentReference =
        options.advancePaymentReference ?? (waived ? 'waived' : null);
      invoiceData.paymentMethod = options.advancePaymentMethod ?? null;
      invoiceData.upiTransactionId = options.advanceUpiTransactionId ?? null;
    }
    writer.set(
      db.collection('commissionInvoices').doc(invoiceId),
      invoiceData,
    );
  } else if (
    !wasAlreadyActive &&
    paymentSettled &&
    invoice &&
    invoice.exists &&
    String(invoice.get('status') || '') === 'pending'
  ) {
    // A legacy pending invoice for a booking which is being paid now is
    // upgraded in the same transaction instead of staying pending forever.
    const waived = options.advancePaymentMethod === 'waived';
    writer.update(db.collection('commissionInvoices').doc(invoiceId), {
      status: 'paid',
      paidAt: options.paidAt ?? firestore.FieldValue.serverTimestamp(),
      paymentReference:
        options.advancePaymentReference ?? (waived ? 'waived' : null),
      paymentMethod: options.advancePaymentMethod ?? null,
      upiTransactionId: options.advanceUpiTransactionId ?? null,
      updatedAt: firestore.FieldValue.serverTimestamp(),
    });
  }

  // -----------------------------------------------------------------------
  // The request.
  // -----------------------------------------------------------------------
  const requestUpdates: Record<string, any> = {
    status: 'adminReviewed',
    adminReviewedAt: firestore.FieldValue.serverTimestamp(),
    invoiceId,
    advancePaid: options.advancePaid,
    advanceAmount: options.advanceAmount,
    advancePaymentReference: options.advancePaymentReference ?? null,
    advancePaymentMethod: options.advancePaymentMethod ?? null,
    advanceUpiTransactionId: options.advanceUpiTransactionId ?? null,
    advancePaymentStatus: options.advancePaymentStatus,
    platformCutTaken: options.platformCutTaken,
    commissionPercentageAtJoin: options.commissionPercentage,
    updatedAt: firestore.FieldValue.serverTimestamp(),
  };
  if (options.paidAt !== undefined) {
    requestUpdates.advancePaidAt = options.paidAt;
  }
  writer.update(db.collection('joinRequests').doc(request.requestId), requestUpdates);

  // -----------------------------------------------------------------------
  // The room takes the new tenant into account.
  //
  // The activation is idempotent: an already active booking is not counted
  // a second time. The counter is server-owned; clients cannot change it.
  // -----------------------------------------------------------------------
  if (!wasAlreadyActive) {
    const newOccupancy = currentOccupancy + 1;
    writer.update(db.collection('rooms').doc(request.roomId), {
      currentOccupancy: newOccupancy,
      status: roomStatusAfterOccupancyChange(
        String(roomData.status || 'available'),
        occupancy,
        newOccupancy,
      ),
      updatedAt: firestore.FieldValue.serverTimestamp(),
    });
  }

  return { invoiceId, roomFull: false };
}
