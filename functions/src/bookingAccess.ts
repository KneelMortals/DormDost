import * as firestore from 'firebase-admin/firestore';
import * as auth from 'firebase-admin/auth';

// Creates the default Firebase app before this module opens Firestore —
// see the comment in `./firebase.ts`.
import './firebase';

const db = firestore.getFirestore();

/**
 * The request statuses which represent an active, joined booking.
 *
 * These are the only requests which contribute to a room's occupancy and
 * the only requests which make a room appear in a student's joined rooms.
 */
export const ACTIVE_BOOKING_STATUSES = [
  'adminReviewed',
  // Legacy spelling of `adminReviewed`; old joined rooms must keep their
  // visit details and review access.
  'admin_reviewed',
];

/**
 * The states of a join request in which the **owner has accepted** it.
 *
 * The owner accepts a request by moving it to `ownerConfirmed`. Older app
 * versions then asked the student for a separate confirmation tap
 * (`studentConfirmed`); payment is now possible directly from
 * `ownerConfirmed` because paying **is** the student's confirmation. Both
 * states become `adminReviewed` once the platform fee is paid.
 *
 * Acceptance alone does **not** unlock the exact address or reviews: an
 * unpaid accepted request can still be cancelled or expire, so both features
 * are gated on an active (paid) booking instead — see
 * `ACTIVE_BOOKING_STATUSES`.
 */
export const OWNER_ACCEPTED_STATUSES = [
  'ownerConfirmed',
  'studentConfirmed',
  ...ACTIVE_BOOKING_STATUSES,
];

/**
 * Whether an account with the given live role may create a booking request.
 *
 * Bookings are for students. Owners and admins may manage listings or
 * review bookings, but they must never be able to become tenants themselves.
 */
export function canCreateBookingForRole(role: unknown): boolean {
  return String(role ?? '').trim().toLowerCase() === 'student';
}

/** The live profile fields which decide whether an account may be a tenant. */
export interface BookingAccountState {
  exists: boolean;
  registrationCompleted: unknown;
  isActive: unknown;
  role: unknown;
  deletionScheduled?: unknown;
  deletionState?: unknown;
}

/**
 * Whether a profile is scheduled for deletion or inside the deletion/restore
 * state machine.
 *
 * Self-service scheduled deletions intentionally keep `isActive === true` so
 * the owner of the account can sign back in and invoke `retainMyAccount`.
 * Until they do, however, the account must not participate in new bookings,
 * approvals, payments, conversations, listings or reviews.
 */
export function hasPendingAccountDeletion(profile: {
  deletionScheduled?: unknown;
  deletionState?: unknown;
}): boolean {
  if (profile.deletionScheduled === true) return true;
  const state = String(profile.deletionState ?? '').trim();
  return state.length > 0;
}

/** Extracts the booking-eligibility fields from a live profile snapshot. */
export function bookingAccountStateFromSnapshot(
  snapshot: firestore.DocumentSnapshot,
): BookingAccountState {
  return {
    exists: snapshot.exists,
    registrationCompleted: snapshot.get('registrationCompleted'),
    isActive: snapshot.get('isActive'),
    role: snapshot.get('role'),
    deletionScheduled: snapshot.get('deletionScheduled'),
    deletionState: snapshot.get('deletionState'),
  };
}

/**
 * Whether a live profile may act as the student in a booking.
 *
 * This is deliberately stricter than checking the role alone. The account
 * must also have completed registration, must still be active, and must not
 * be scheduled for deletion; otherwise a banned, half-registered or
 * pending-deletion account could pass the student-role check.
 *
 * The live Firebase Auth phone is deliberately not part of this pure
 * Firestore-state decision. Callers authorize the phone separately before
 * entering a transaction, because the server-owned `phoneVerified` field is
 * only a rules-facing cache and a best-effort cache refresh must never
 * invalidate an otherwise valid live identity.
 */
export function canBookAsStudent<T extends BookingAccountState>(
  profile: T,
): boolean {
  return (
    profile.exists &&
    profile.registrationCompleted === true &&
    profile.isActive === true &&
    !hasPendingAccountDeletion(profile) &&
    canCreateBookingForRole(profile.role)
  );
}

/**
 * Whether a live profile may act as the owner of a room booking.
 *
 * Owner approval and cancellation are owner-only operations. The role is
 * checked in Firestore (the live source of truth), together with the
 * registration, activation and scheduled-deletion state, so a demoted,
 * banned or pending-deletion owner cannot keep using an already-issued owner
 * token or receive new bookings/payments while scheduled for deletion.
 */
export function canActAsRoomOwner<T extends BookingAccountState>(
  profile: T,
): boolean {
  return (
    profile.exists &&
    profile.registrationCompleted === true &&
    profile.isActive === true &&
    !hasPendingAccountDeletion(profile) &&
    String(profile.role ?? '').trim().toLowerCase() === 'owner'
  );
}

/**
 * Whether a booking has two distinct, identified parties.
 *
 * A tenant and the owner may never be the same account. Empty identities are
 * rejected as well: a malformed request must not be activated.
 */
export function hasValidBookingParties(value: Record<string, any>): boolean {
  const studentId = String(value.studentId || '').trim();
  const ownerId = String(value.ownerId || '').trim();
  return !!studentId && !!ownerId && studentId !== ownerId;
}

/**
 * Whether a payment record belongs to exactly the booking request which is
 * being verified.
 *
 * Every identity is compared: request id, tenant, owner and room. A payment
 * for another booking can therefore never activate this request.
 */
export function paymentMatchesBookingRequest(
  payment: Record<string, any>,
  request: Record<string, any>,
  requestId: string,
): boolean {
  const expectedRequestId = String(requestId || '').trim();
  if (!expectedRequestId) return false;

  const storedRequestId = String(request.requestId || '').trim();
  if (storedRequestId && storedRequestId !== expectedRequestId) return false;

  return (
    String(payment.requestId || '').trim() === expectedRequestId &&
    String(payment.studentId || '').trim() ===
      String(request.studentId || '').trim() &&
    String(payment.ownerId || '').trim() === String(request.ownerId || '').trim() &&
    String(payment.roomId || '').trim() === String(request.roomId || '').trim()
  );
}

/**
 * Whether the owner has accepted a request that is in the given state.
 */
export function ownerHasAccepted(status: string): boolean {
  return OWNER_ACCEPTED_STATUSES.indexOf(status) >= 0;
}

/**
 * Whether the platform fee for a booking has been paid and settled.
 *
 * Only a captured Razorpay payment (or a legacy verified payment) counts.
 * A pending checkout order, a failed attempt or a refunded payment is not
 * money in hand: the booking can still be cancelled, declined or closed
 * automatically while such an attempt exists. If a payment is captured after
 * the booking closed, the server refunds it automatically.
 *
 * The status alone is not enough: the payment fields are what really matter,
 * and the status is only the summary of them.
 */
export function paymentAlreadyMade(request: Record<string, any>): boolean {
  if (request.advancePaid === true) return true;
  if (request.platformCutTaken === true) return true;

  const status = String(request.advancePaymentStatus || '');
  return status === 'verified';
}

/**
 * How long a booking request may stay unpaid after the owner accepted it.
 *
 * The platform-fee payment window starts when the owner accepts the request
 * (`ownerConfirmedAt`). If an older document has no acceptance timestamp,
 * its creation time is used, so the clock can never be skipped forever.
 */
export const BOOKING_PAYMENT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The accepted request states in which the platform-fee payment is due.
 *
 * The legacy snake-case spellings are included because old documents may
 * still carry them.
 */
export const AWAITING_PAYMENT_STATUSES = [
  'ownerConfirmed',
  'owner_confirmed',
  'studentConfirmed',
  'student_confirmed',
];

/**
 * Whether the platform fee of a request is payable in the given state.
 *
 * The owner's acceptance (`ownerConfirmed`) is what creates the payment
 * obligation. `studentConfirmed` is the legacy state written by older app
 * versions that asked for a separate confirmation tap; it stays payable so
 * those devices keep working. Every other state — pending, active, closed —
 * is not payable.
 */
export function isAwaitingPaymentStatus(status: string): boolean {
  return AWAITING_PAYMENT_STATUSES.indexOf(String(status || '').trim()) >= 0;
}

/**
 * The request states in which a booking is over for good.
 *
 * A cancelled, declined or automatically closed request can never become a
 * live booking again. The records which belong to it are therefore
 * **history**, not live booking data — as long as no money is still waiting
 * for its settlement.
 */
export const TERMINAL_BOOKING_STATUSES = ['cancelled', 'rejected', 'autoClosed'];

/** Reads a Firestore timestamp-like value into epoch milliseconds. */
export function timestampMillis(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value === 'object') {
    const candidate = value as Record<string, any>;
    if (typeof candidate.toMillis === 'function') {
      const millis = Number(candidate.toMillis());
      if (Number.isFinite(millis)) return millis;
    }
    const seconds = Number(candidate.seconds ?? candidate._seconds);
    if (Number.isFinite(seconds)) {
      const nanos = Number(candidate.nanoseconds ?? candidate._nanoseconds ?? 0);
      return (
        seconds * 1000 +
        Math.floor((Number.isFinite(nanos) ? nanos : 0) / 1e6)
      );
    }
  }
  return null;
}

/**
 * The moment the 24-hour payment window starts.
 *
 * The owner's acceptance is the anchor. A legacy document without
 * `ownerConfirmedAt` falls back to its creation time.
 */
export function paymentDeadlineAnchorMs(
  request: Record<string, any>,
): number | null {
  return (
    timestampMillis(request.ownerConfirmedAt) ??
    timestampMillis(request.createdAt)
  );
}

/**
 * Whether a booking request is past its 24-hour payment window and still
 * unpaid.
 *
 * Only accepted, not-yet-active requests with no settled payment qualify.
 * A pending checkout order does not stop the timeout: an abandoned checkout
 * must not keep a room blocked forever. A captured payment for a request
 * which was closed in the meantime is refunded automatically.
 */
export function isRequestExpiredUnpaid(
  request: Record<string, any>,
  nowMs: number,
): boolean {
  const status = String(request.status || '').trim();
  if (AWAITING_PAYMENT_STATUSES.indexOf(status) < 0) return false;
  if (paymentAlreadyMade(request)) return false;

  const anchor = paymentDeadlineAnchorMs(request);
  if (anchor === null) return false;
  return nowMs >= anchor + BOOKING_PAYMENT_WINDOW_MS;
}

/**
 * Whether a payment document is already settled (verified).
 *
 * Pending, failed and refunded checkout attempts are deliberately **not**
 * awaiting settlement: there is no administrator who has to decide them any
 * more, so they must not stop the timeout sweep or an expiry guard. A
 * captured payment for a request which already closed is refunded by the
 * payment settlement path.
 */
export function paymentIsAwaitingSettlement(
  payment: Record<string, any> | null | undefined,
): boolean {
  if (!payment) return false;
  const status = String(payment.status || '').trim();
  return status === 'verified';
}

/**
 * Whether a booking request still keeps an account from being deleted.
 *
 * The rule distinguishes **live** booking data from **historical** data:
 *
 *  - An active booking (`adminReviewed`) still occupies a room. It blocks the
 *    deletion until the booking is released.
 *  - A request which is still open (`pending`, `ownerConfirmed`,
 *    `studentConfirmed`) and which already carries a settled payment still
 *    needs its booking data protected.
 *  - A **cancelled** or **declined** request whose payment was settled is
 *    history. There is no administrator verification queue any more: a
 *    pending checkout attempt does not block deletion either, because a
 *    captured payment for a closed booking is refunded automatically.
 */
export function requestBlocksAccountDeletion(
  request: Record<string, any>,
): boolean {
  const status = String(request.status || '').trim();

  // An active booking is live data, whatever the payment state says.
  // `ACTIVE_BOOKING_STATUSES` is used directly because `./bookings` imports
  // this module — importing it back would create a cycle.
  if (ACTIVE_BOOKING_STATUSES.indexOf(status) >= 0) return true;

  const terminal = TERMINAL_BOOKING_STATUSES.indexOf(status) >= 0;
  if (terminal) {
    // Terminal requests are history. A late captured payment is refunded
    // through the payment webhook even if the payment document disappears
    // with the account.
    return false;
  }

  // An open request with a settled payment still protects the booking data.
  return paymentAlreadyMade(request);
}

/**
 * Whether a payment record still keeps an account from being deleted.
 *
 * With Razorpay there is no administrator verification queue: pending,
 * failed and refunded attempts are transient, and a captured payment is
 * settled automatically. The booking itself is protected by
 * [requestBlocksAccountDeletion], which blocks an account which still owns a
 * live room or an open request with a settled payment.
 */
export function paymentBlocksAccountDeletion(
  _payment: Record<string, any>,
): boolean {
  return false;
}

/**
 * The request states in which a student may still withdraw their request.
 *
 * The snake-case spellings are legacy documents which the Flutter model
 * already normalizes to their canonical enum values. Accepting them here
 * keeps the server in step with the action shown by the app.
 */
const STUDENT_CANCELLABLE_STATUSES = [
  'pending',
  'ownerConfirmed',
  'owner_confirmed',
  'studentConfirmed',
  'student_confirmed',
];

/**
 * Whether a student may withdraw their own request before joining a room.
 *
 * A student may cancel a request which is still pending, or one which has
 * been confirmed by both sides but has not become an active booking yet.
 * Once the booking is active (`adminReviewed`) the student has joined the
 * room: only the room owner or an administrator may end it, and doing so must
 * go through the room-status release path.
 *
 * Only a **settled** (captured) payment blocks a direct cancellation. A
 * pending Razorpay checkout can still be abandoned; if the student completes
 * the payment after cancelling, the server refunds it automatically.
 */
export function canStudentCancelBooking(
  status: string,
  request: Record<string, any>,
): boolean {
  if (!STUDENT_CANCELLABLE_STATUSES.includes(status)) {
    return false;
  }
  return !paymentAlreadyMade(request);
}

/**
 * The name of a user — used to show who wrote a review.
 */
export async function displayNameOf(uid: string): Promise<string> {
  try {
    const snapshot = await db.collection('users').doc(uid).get();
    const name = String(snapshot.get('name') || '').trim();
    if (name) return name;

    const email = String(snapshot.get('email') || '').trim();
    if (email) return email.split('@')[0];

    const user = await auth.getAuth().getUser(uid);
    return String(user.displayName || user.email || '').split('@')[0];
  } catch (error) {
    console.error('Could not read the name of a user:', error);
    return '';
  }
}
