// Tests for the pure helpers of the backend.
//
// These are the rules that decide whether a booking may be cancelled,
// whether a student may review a room and what happens to a listing whose
// occupancy changed. They are the heart of the booking flow, and they are
// easy to get wrong — so they are tested directly.
//
//   node tools/functions_unit_test.mjs
//
// The helpers are read from the **compiled** output (`functions/lib`), so
// the test runs against exactly the code that is deployed.

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);

let pass = 0;
let fail = 0;
const failures = [];

function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    pass++;
    console.log(`  PASS  ${label}`);
  } else {
    fail++;
    failures.push(label);
    console.log(
      `  FAIL  ${label}  expected ${JSON.stringify(expected)} but got ${JSON.stringify(actual)}`,
    );
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

// The compiled helpers.
const {
  roomStatusAfterOccupancyChange,
  isActiveBookingStatus,
  commissionFor,
} = require(path.join(ROOT, 'functions', 'lib', 'bookings.js'));
const {
  verifyRazorpayCheckoutSignature,
  verifyRazorpayWebhookSignature,
  readRazorpayCredentials,
  readRazorpayWebhookSecret,
  razorpayApiBaseUrl,
} = require(path.join(ROOT, 'functions', 'lib', 'razorpay.js'));
const {
  BOOKING_PAYMENT_WINDOW_MS,
  AWAITING_PAYMENT_STATUSES,
  TERMINAL_BOOKING_STATUSES,
  ownerHasAccepted,
  paymentAlreadyMade,
  canStudentCancelBooking,
  canCreateBookingForRole,
  canBookAsStudent,
  canActAsRoomOwner,
  hasValidBookingParties,
  paymentMatchesBookingRequest,
  requestBlocksAccountDeletion,
  timestampMillis,
  paymentDeadlineAnchorMs,
  isRequestExpiredUnpaid,
  paymentIsAwaitingSettlement,
  paymentBlocksAccountDeletion,
} = require(path.join(ROOT, 'functions', 'lib', 'bookingAccess.js'));
const {
  autoCloseNotificationBody,
} = require(path.join(ROOT, 'functions', 'lib', 'autoClose.js'));
const {
  canCompleteRegistration,
  canClaimRegistrationRole,
  hasClaimedRegistrationRole,
  resolveRegistrationRole,
} = require(path.join(ROOT, 'functions', 'lib', 'registrationAccess.js'));
const { roleChangeRequestEffect } = require(
  path.join(ROOT, 'functions', 'lib', 'roleChangeAccess.js'),
);
const {
  appCheckEnforcementRequested,
  parseAppVersion,
  compareAppVersions,
  unwrapCallableRequest,
  minimumRequiredAppVersion,
  decideClientVersion,
  assertSupportedClientVersion,
} = require(path.join(ROOT, 'functions', 'lib', 'appCheck.js'));
const {
  parsePlatformFeePercentage,
  platformFeeFor,
  resolveAgreedTermsFromData,
} = require(path.join(ROOT, 'functions', 'lib', 'platform.js'));
const {
  decideRoomBookingEligibility,
  isValidCurrentOccupancy,
  isValidMonthlyRent,
  isValidRoomCapacity,
  readRoomCapacityState,
} = require(path.join(ROOT, 'functions', 'lib', 'roomValidation.js'));

// ---------------------------------------------------------------------------
section('the canonical room listing contract');

check('a rent at the lower limit is accepted', isValidMonthlyRent(1000), true);
check('a rent at the upper limit is accepted', isValidMonthlyRent(1000000), true);
check('a rent below the lower limit is refused', isValidMonthlyRent(999), false);
check('a rent above the upper limit is refused', isValidMonthlyRent(1000001), false);
check('a numeric-string rent is refused', isValidMonthlyRent('5000'), false);
check('a non-finite rent is refused', isValidMonthlyRent(Number.NaN), false);
check('a whole-number capacity is accepted', isValidRoomCapacity(2), true);
check('a fractional capacity is refused', isValidRoomCapacity(1.5), false);
check('a capacity above the limit is refused', isValidRoomCapacity(21), false);
check('a negative occupancy is refused', isValidCurrentOccupancy(-1), false);
check('a fractional occupancy is refused', isValidCurrentOccupancy(0.5), false);
check(
  'a missing occupancy counter is refused',
  readRoomCapacityState({ occupancy: 2 }),
  null,
);
check(
  'an occupancy above the capacity is refused',
  readRoomCapacityState({ occupancy: 2, currentOccupancy: 3 }),
  null,
);
check(
  'a valid capacity and occupancy are accepted',
  readRoomCapacityState({ occupancy: 2, currentOccupancy: 1 }),
  { capacity: 2, currentOccupancy: 1 },
);

const eligibleRoom = {
  ownerId: 'owner-1',
  status: 'available',
  isAvailable: true,
  monthlyRent: 5000,
  occupancy: 2,
  currentOccupancy: 0,
};
check(
  'an available room with a free slot is eligible',
  decideRoomBookingEligibility(eligibleRoom, 'owner-1'),
  { allowed: true, capacity: { capacity: 2, currentOccupancy: 0 } },
);
check(
  'a room with another owner is refused',
  decideRoomBookingEligibility(eligibleRoom, 'owner-2').reason,
  'owner-mismatch',
);
check(
  'a room which left the market is refused',
  decideRoomBookingEligibility({ ...eligibleRoom, status: 'inactive' }, 'owner-1')
    .reason,
  'unavailable',
);
check(
  'a room being deleted is refused',
  decideRoomBookingEligibility(
    { ...eligibleRoom, deletionInProgress: true },
    'owner-1',
  ).reason,
  'unavailable',
);
check(
  'a room with a malformed rent is refused',
  decideRoomBookingEligibility({ ...eligibleRoom, monthlyRent: '5000' }, 'owner-1')
    .reason,
  'invalid-rent',
);
check(
  'a full room is refused',
  decideRoomBookingEligibility(
    { ...eligibleRoom, currentOccupancy: 2 },
    'owner-1',
  ).reason,
  'full',
);

// ---------------------------------------------------------------------------
section('the status of a room after its occupancy changed');

check(
  'a room with a free slot stays available',
  roomStatusAfterOccupancyChange('available', 2, 1),
  'available',
);
check(
  'a room whose last slot was taken becomes occupied',
  roomStatusAfterOccupancyChange('available', 2, 2),
  'occupied',
);
check(
  'an inactive listing stays inactive — a booking may not publish it',
  roomStatusAfterOccupancyChange('inactive', 2, 1),
  'inactive',
);
check(
  'an inactive listing stays inactive even when it is full',
  roomStatusAfterOccupancyChange('inactive', 2, 2),
  'inactive',
);
check(
  'an occupied room that frees a slot becomes available',
  roomStatusAfterOccupancyChange('occupied', 2, 1),
  'available',
);

// ---------------------------------------------------------------------------
section('the role that may create a booking');

check('a student may book a room', canCreateBookingForRole('student'), true);
check('an owner may not book a room', canCreateBookingForRole('owner'), false);
check('an admin may not book a room', canCreateBookingForRole('admin'), false);
check('an unknown role may not book a room', canCreateBookingForRole('unknown'), false);
check('a missing role may not book a room', canCreateBookingForRole(null), false);

const liveStudent = {
  exists: true,
  registrationCompleted: true,
  isActive: true,
  role: 'student',
  phoneVerified: true,
};
check(
  'a live, registered student may book a room',
  canBookAsStudent(liveStudent),
  true,
);
check(
  'an owner profile may not book a room',
  canBookAsStudent({ ...liveStudent, role: 'owner' }),
  false,
);
check(
  'an inactive student may not book a room',
  canBookAsStudent({ ...liveStudent, isActive: false }),
  false,
);
check(
  'an incomplete student registration may not book a room',
  canBookAsStudent({ ...liveStudent, registrationCompleted: false }),
  false,
);
check(
  'a stale false student phone cache does not decide booking access',
  canBookAsStudent({ ...liveStudent, phoneVerified: false }),
  true,
);
check(
  'a missing student profile may not book a room',
  canBookAsStudent({ ...liveStudent, exists: false }),
  false,
);

const liveOwner = {
  exists: true,
  registrationCompleted: true,
  isActive: true,
  role: 'owner',
  phoneVerified: true,
};
check(
  'a live owner may manage an owner-side booking',
  canActAsRoomOwner(liveOwner),
  true,
);
check(
  'a demoted owner may not manage an owner-side booking',
  canActAsRoomOwner({ ...liveOwner, role: 'student' }),
  false,
);
check(
  'a banned owner may not manage an owner-side booking',
  canActAsRoomOwner({ ...liveOwner, isActive: false }),
  false,
);
check(
  'an incomplete owner registration may not manage a booking',
  canActAsRoomOwner({ ...liveOwner, registrationCompleted: false }),
  false,
);
check(
  'a stale false owner phone cache does not decide owner access',
  canActAsRoomOwner({ ...liveOwner, phoneVerified: false }),
  true,
);

// ---------------------------------------------------------------------------
section('the identities which belong to a booking');

check(
  'a student and a different owner form valid parties',
  hasValidBookingParties({
    studentId: 'student-1',
    ownerId: 'owner-1',
  }),
  true,
);
check(
  'an owner may not be their own tenant',
  hasValidBookingParties({
    studentId: 'owner-1',
    ownerId: 'owner-1',
  }),
  false,
);
check(
  'a missing tenant is not a valid booking party',
  hasValidBookingParties({
    studentId: '',
    ownerId: 'owner-1',
  }),
  false,
);

const matchingPayment = {
  requestId: 'JRQ-1',
  studentId: 'student-1',
  ownerId: 'owner-1',
  roomId: 'room-1',
};
const matchingRequest = {
  requestId: 'JRQ-1',
  studentId: 'student-1',
  ownerId: 'owner-1',
  roomId: 'room-1',
};
check(
  'a payment with all matching identities belongs to the request',
  paymentMatchesBookingRequest(
    matchingPayment,
    matchingRequest,
    'JRQ-1',
  ),
  true,
);
check(
  'a payment for another tenant is refused',
  paymentMatchesBookingRequest(
    { ...matchingPayment, studentId: 'student-2' },
    matchingRequest,
    'JRQ-1',
  ),
  false,
);
check(
  'a payment for another room is refused',
  paymentMatchesBookingRequest(
    { ...matchingPayment, roomId: 'room-2' },
    matchingRequest,
    'JRQ-1',
  ),
  false,
);
check(
  'a payment for another request is refused',
  paymentMatchesBookingRequest(
    { ...matchingPayment, requestId: 'JRQ-2' },
    matchingRequest,
    'JRQ-1',
  ),
  false,
);

// ---------------------------------------------------------------------------
section('whether a profile may still finish registration');

const incompleteStudent = {
  exists: true,
  registrationCompleted: false,
  isActive: true,
  roleClaimed: false,
  role: 'student',
};
check(
  'a trigger-created incomplete profile may finish registration',
  canCompleteRegistration(incompleteStudent),
  true,
);
check(
  'a profile which does not exist yet may finish registration',
  canCompleteRegistration({
    exists: false,
    registrationCompleted: null,
    isActive: null,
    roleClaimed: null,
    role: null,
  }),
  true,
);
check(
  'a completed owner may not claim a role again',
  canCompleteRegistration({
    ...incompleteStudent,
    registrationCompleted: true,
    role: 'owner',
    roleClaimed: true,
  }),
  false,
);
check(
  'an inactive incomplete profile may not finish registration',
  canCompleteRegistration({ ...incompleteStudent, isActive: false }),
  false,
);
check(
  'an incomplete profile without an activation marker may not be reactivated',
  canCompleteRegistration({ ...incompleteStudent, isActive: null }),
  false,
);
check(
  'a legacy profile without the marker may not claim a role again',
  canCompleteRegistration({
    ...incompleteStudent,
    registrationCompleted: null,
  }),
  false,
);
check(
  'an incomplete profile may claim its role once',
  canClaimRegistrationRole(incompleteStudent),
  true,
);
check(
  'an already claimed role may not be claimed again',
  canClaimRegistrationRole({
    ...incompleteStudent,
    role: 'owner',
    roleClaimed: true,
  }),
  false,
);
check(
  'a legacy owner role is treated as already claimed',
  canClaimRegistrationRole({
    ...incompleteStudent,
    role: 'owner',
    roleClaimed: false,
  }),
  false,
);
check(
  'the trigger default student role is not treated as claimed',
  hasClaimedRegistrationRole(incompleteStudent),
  false,
);
check(
  'a selected owner role is treated as claimed',
  hasClaimedRegistrationRole({
    ...incompleteStudent,
    role: 'owner',
    roleClaimed: true,
  }),
  true,
);
check(
  'a selected owner role is preserved when registration completes',
  resolveRegistrationRole(
    {
      ...incompleteStudent,
      role: 'owner',
      roleClaimed: true,
    },
    'student',
  ),
  'owner',
);
check(
  'an unclaimed registration may select the owner role',
  resolveRegistrationRole(incompleteStudent, 'owner'),
  'owner',
);
check(
  'a missing profile may select the owner role',
  resolveRegistrationRole(
    {
      exists: false,
      registrationCompleted: null,
      isActive: null,
      roleClaimed: null,
      role: null,
    },
    'owner',
  ),
  'owner',
);
check(
  'an invalid locked role is not silently overwritten',
  resolveRegistrationRole(
    {
      ...incompleteStudent,
      role: 'invalid',
      roleClaimed: true,
    },
    'student',
  ),
  null,
);

// ---------------------------------------------------------------------------
section('the states in which the owner has accepted the request');

check('a pending request is not an acceptance', ownerHasAccepted('pending'), false);
check(
  'the approval of the owner is an acceptance',
  ownerHasAccepted('ownerConfirmed'),
  true,
);
check(
  'the confirmation of the student is an acceptance',
  ownerHasAccepted('studentConfirmed'),
  true,
);
check(
  'the review of the admin is an acceptance',
  ownerHasAccepted('adminReviewed'),
  true,
);
check(
  'the legacy admin_reviewed spelling is also an acceptance',
  ownerHasAccepted('admin_reviewed'),
  true,
);
check('a declined request is not an acceptance', ownerHasAccepted('rejected'), false);
check('a cancelled request is not an acceptance', ownerHasAccepted('cancelled'), false);
check('an unknown state is not an acceptance', ownerHasAccepted('something'), false);

// ---------------------------------------------------------------------------
section('whether a booking has reached a live payment state');

check('nothing was paid', paymentAlreadyMade({}), false);
check(
  'the advance is paid',
  paymentAlreadyMade({ advancePaid: true }),
  true,
);
check(
  'the platform cut was taken',
  paymentAlreadyMade({ platformCutTaken: true }),
  true,
);
check(
  'a legacy submitted payment was never captured',
  paymentAlreadyMade({ advancePaymentStatus: 'submitted' }),
  false,
);
check(
  'the payment was verified',
  paymentAlreadyMade({ advancePaymentStatus: 'verified' }),
  true,
);
check(
  'a pending checkout is not money in hand',
  paymentAlreadyMade({ advancePaymentStatus: 'pending' }),
  false,
);
check(
  'a failed checkout attempt is not money in hand',
  paymentAlreadyMade({ advancePaymentStatus: 'failed' }),
  false,
);
check(
  'a refunded payment is not money in hand',
  paymentAlreadyMade({ advancePaymentStatus: 'refunded' }),
  false,
);
check(
  'the payment was rejected — no money arrived',
  paymentAlreadyMade({ advancePaymentStatus: 'rejected' }),
  false,
);
check(
  'the advance is explicitly not paid',
  paymentAlreadyMade({ advancePaid: false, advancePaymentStatus: null }),
  false,
);

// ---------------------------------------------------------------------------
section('when a student may withdraw a booking request');

check(
  'a pending request may be withdrawn',
  canStudentCancelBooking('pending', {}),
  true,
);
check(
  'an owner-confirmed request may be withdrawn',
  canStudentCancelBooking('ownerConfirmed', {}),
  true,
);
check(
  'a confirmed but inactive request may be withdrawn',
  canStudentCancelBooking('studentConfirmed', {}),
  true,
);
check(
  'a legacy owner-confirmed request may be withdrawn',
  canStudentCancelBooking('owner_confirmed', {}),
  true,
);
check(
  'a legacy student-confirmed request may be withdrawn',
  canStudentCancelBooking('student_confirmed', {}),
  true,
);
check(
  'an active joined booking may not be withdrawn by the student',
  canStudentCancelBooking('adminReviewed', {}),
  false,
);
check(
  'a legacy active joined booking may not be withdrawn by the student',
  canStudentCancelBooking('admin_reviewed', {}),
  false,
);
check(
  'a pending Razorpay checkout does not block withdrawal',
  canStudentCancelBooking('studentConfirmed', {
    advancePaymentStatus: 'pending',
  }),
  true,
);
check(
  'a failed Razorpay attempt does not block withdrawal',
  canStudentCancelBooking('studentConfirmed', {
    advancePaymentStatus: 'failed',
  }),
  true,
);
check(
  'a captured (verified) payment blocks withdrawal',
  canStudentCancelBooking('studentConfirmed', {
    advancePaymentStatus: 'verified',
  }),
  false,
);
check(
  'an advance-paid request blocks withdrawal',
  canStudentCancelBooking('studentConfirmed', { advancePaid: true }),
  false,
);
check(
  'a request with the platform cut taken blocks withdrawal',
  canStudentCancelBooking('studentConfirmed', { platformCutTaken: true }),
  false,
);
check(
  'an unknown request state may not be withdrawn',
  canStudentCancelBooking('unknown', {}),
  false,
);

// ---------------------------------------------------------------------------
section('the 24-hour auto-close of unpaid booking requests');

const HOUR = 60 * 60 * 1000;
const acceptedAt = new Date('2026-12-01T10:00:00.000Z');

check('the payment window is 24 hours', BOOKING_PAYMENT_WINDOW_MS, 24 * HOUR);
check(
  'both accepted states are awaiting payment',
  AWAITING_PAYMENT_STATUSES,
  ['ownerConfirmed', 'owner_confirmed', 'studentConfirmed', 'student_confirmed'],
);
check(
  'autoClosed is a terminal booking state',
  TERMINAL_BOOKING_STATUSES.includes('autoClosed'),
  true,
);
check(
  'a date is read into epoch milliseconds',
  timestampMillis(acceptedAt),
  acceptedAt.getTime(),
);
check('a numeric timestamp is read as milliseconds', timestampMillis(1234), 1234);
check(
  'an ISO timestamp string is parsed',
  timestampMillis('2026-12-01T10:00:00.000Z'),
  acceptedAt.getTime(),
);
check(
  'a Firestore-style timestamp with toMillis is read',
  timestampMillis({ toMillis: () => acceptedAt.getTime() }),
  acceptedAt.getTime(),
);
check(
  'a Firestore-style timestamp with seconds is read',
  timestampMillis({ seconds: acceptedAt.getTime() / 1000, nanoseconds: 0 }),
  acceptedAt.getTime(),
);
check('a malformed timestamp is refused', timestampMillis('not-a-date'), null);
check('a missing timestamp is refused', timestampMillis(undefined), null);

check(
  'the acceptance time anchors the payment window',
  paymentDeadlineAnchorMs({
    createdAt: new Date('2026-12-01T08:00:00.000Z'),
    ownerConfirmedAt: acceptedAt,
  }),
  acceptedAt.getTime(),
);
check(
  'a legacy request without ownerConfirmedAt falls back to createdAt',
  paymentDeadlineAnchorMs({
    createdAt: new Date('2026-12-01T08:00:00.000Z'),
  }),
  new Date('2026-12-01T08:00:00.000Z').getTime(),
);

const acceptedUnpaid = {
  status: 'ownerConfirmed',
  ownerConfirmedAt: acceptedAt,
  createdAt: new Date('2026-11-30T10:00:00.000Z'),
};
check(
  'an accepted unpaid request is still open one minute before 24 hours',
  isRequestExpiredUnpaid(acceptedUnpaid, acceptedAt.getTime() + 24 * HOUR - 60000),
  false,
);
check(
  'an accepted unpaid request expires at exactly 24 hours',
  isRequestExpiredUnpaid(acceptedUnpaid, acceptedAt.getTime() + 24 * HOUR),
  true,
);
check(
  'an accepted unpaid request is expired after 25 hours',
  isRequestExpiredUnpaid(acceptedUnpaid, acceptedAt.getTime() + 25 * HOUR),
  true,
);
check(
  'a student-confirmed unpaid request also expires after 24 hours',
  isRequestExpiredUnpaid(
    { ...acceptedUnpaid, status: 'studentConfirmed' },
    acceptedAt.getTime() + 25 * HOUR,
  ),
  true,
);
check(
  'a legacy owner_confirmed request also expires',
  isRequestExpiredUnpaid(
    { ...acceptedUnpaid, status: 'owner_confirmed' },
    acceptedAt.getTime() + 25 * HOUR,
  ),
  true,
);
check(
  'a legacy student_confirmed request also expires',
  isRequestExpiredUnpaid(
    { ...acceptedUnpaid, status: 'student_confirmed' },
    acceptedAt.getTime() + 25 * HOUR,
  ),
  true,
);
check(
  'a pending request never expires before the owner accepts it',
  isRequestExpiredUnpaid(
    { ...acceptedUnpaid, status: 'pending' },
    acceptedAt.getTime() + 25 * HOUR,
  ),
  false,
);
check(
  'an active booking is never auto-closed by the timeout',
  isRequestExpiredUnpaid(
    { ...acceptedUnpaid, status: 'adminReviewed' },
    acceptedAt.getTime() + 25 * HOUR,
  ),
  false,
);
check(
  'a cancelled request stays cancelled',
  isRequestExpiredUnpaid(
    { ...acceptedUnpaid, status: 'cancelled' },
    acceptedAt.getTime() + 25 * HOUR,
  ),
  false,
);
check(
  'a legacy submitted payment does not protect an expired request',
  isRequestExpiredUnpaid(
    { ...acceptedUnpaid, advancePaymentStatus: 'submitted' },
    acceptedAt.getTime() + 25 * HOUR,
  ),
  true,
);
check(
  'a pending Razorpay checkout does not protect an expired request',
  isRequestExpiredUnpaid(
    { ...acceptedUnpaid, advancePaymentStatus: 'pending' },
    acceptedAt.getTime() + 25 * HOUR,
  ),
  true,
);
check(
  'a failed payment attempt does not protect an expired request',
  isRequestExpiredUnpaid(
    { ...acceptedUnpaid, advancePaymentStatus: 'failed' },
    acceptedAt.getTime() + 25 * HOUR,
  ),
  true,
);
check(
  'a request with a verified payment is not expired unpaid',
  isRequestExpiredUnpaid(
    { ...acceptedUnpaid, advancePaymentStatus: 'verified' },
    acceptedAt.getTime() + 25 * HOUR,
  ),
  false,
);
check(
  'a request with advancePaid is not expired unpaid',
  isRequestExpiredUnpaid(
    { ...acceptedUnpaid, advancePaid: true },
    acceptedAt.getTime() + 25 * HOUR,
  ),
  false,
);
check(
  'a request whose payment was rejected can expire again',
  isRequestExpiredUnpaid(
    { ...acceptedUnpaid, advancePaymentStatus: 'rejected' },
    acceptedAt.getTime() + 25 * HOUR,
  ),
  true,
);
check(
  'a legacy request uses createdAt when ownerConfirmedAt is absent',
  isRequestExpiredUnpaid(
    {
      status: 'ownerConfirmed',
      createdAt: new Date('2026-12-01T10:00:00.000Z'),
    },
    acceptedAt.getTime() + 25 * HOUR,
  ),
  true,
);
check(
  'a request with no timestamps never expires by accident',
  isRequestExpiredUnpaid({ status: 'ownerConfirmed' }, Date.now()),
  false,
);
check(
  'a legacy submitted payment record no longer protects the request',
  paymentIsAwaitingSettlement({ status: 'submitted' }),
  false,
);
check(
  'a verified payment record protects the request',
  paymentIsAwaitingSettlement({ status: 'verified' }),
  true,
);
check(
  'a pending checkout does not protect the request',
  paymentIsAwaitingSettlement({ status: 'pending' }),
  false,
);
check(
  'a failed checkout does not protect the request',
  paymentIsAwaitingSettlement({ status: 'failed' }),
  false,
);
check(
  'a refunded payment does not protect the request',
  paymentIsAwaitingSettlement({ status: 'refunded' }),
  false,
);
check(
  'a rejected payment record does not protect the request',
  paymentIsAwaitingSettlement({ status: 'rejected' }),
  false,
);
check(
  'a missing payment record does not protect the request',
  paymentIsAwaitingSettlement(null),
  false,
);
check(
  'an auto-closed unpaid request does not block account deletion',
  requestBlocksAccountDeletion({ status: 'autoClosed' }),
  false,
);
check(
  'an auto-closed request with a legacy submitted payment does not block account deletion',
  requestBlocksAccountDeletion({
    status: 'autoClosed',
    advancePaymentStatus: 'submitted',
  }),
  false,
);
check(
  'an auto-closed request with a verified payment does not block account deletion',
  requestBlocksAccountDeletion({
    status: 'autoClosed',
    advancePaymentStatus: 'verified',
  }),
  false,
);
check(
  'an open request with a verified payment blocks account deletion',
  requestBlocksAccountDeletion({
    status: 'studentConfirmed',
    advancePaymentStatus: 'verified',
  }),
  true,
);
check(
  'an open request with only a pending checkout does not block account deletion',
  requestBlocksAccountDeletion({
    status: 'studentConfirmed',
    advancePaymentStatus: 'pending',
  }),
  false,
);
check(
  'payment records never block account deletion any more',
  paymentBlocksAccountDeletion({ status: 'verified' }),
  false,
);
check(
  'an auto-closed request with a rejected payment does not block deletion',
  requestBlocksAccountDeletion({
    status: 'autoClosed',
    advancePaymentStatus: 'rejected',
  }),
  false,
);
check(
  'an auto-closed request does not change an unrelated role change',
  roleChangeRequestEffect('student', 'owner', { status: 'autoClosed' }),
  'keep',
);
check(
  'an auto-closed request with a legacy submitted payment does not block a role change',
  roleChangeRequestEffect('student', 'owner', {
    status: 'autoClosed',
    advancePaymentStatus: 'submitted',
  }),
  'keep',
);
check(
  'an auto-closed request with a verified payment still blocks a role change',
  roleChangeRequestEffect('student', 'owner', {
    status: 'autoClosed',
    advancePaymentStatus: 'verified',
  }),
  'block-payment',
);
check(
  'the timeout notification explains the 24-hour window',
  autoCloseNotificationBody('timeout', true).includes('24 hours'),
  true,
);
check(
  'the room-taken notification explains another student paid',
  autoCloseNotificationBody('roomTaken', true).includes('another student paid'),
  true,
);
check(
  'the owner is told another student paid for the room',
  autoCloseNotificationBody('roomTaken', false).includes('another student paid'),
  true,
);

// ---------------------------------------------------------------------------
section('how a role change affects an existing booking');

check(
  'an unchanged role leaves an active booking alone',
  roleChangeRequestEffect('student', 'student', {
    status: 'adminReviewed',
  }),
  'keep',
);
check(
  'an active booking blocks a role change',
  roleChangeRequestEffect('student', 'owner', {
    status: 'adminReviewed',
  }),
  'block-active',
);
check(
  'a verified payment blocks a role change',
  roleChangeRequestEffect('student', 'owner', {
    status: 'studentConfirmed',
    advancePaymentStatus: 'verified',
  }),
  'block-payment',
);
check(
  'a pending checkout does not stop an open request from being cancelled on a role change',
  roleChangeRequestEffect('student', 'owner', {
    status: 'studentConfirmed',
    advancePaymentStatus: 'pending',
  }),
  'cancel',
);
check(
  'an open request is cancelled when the student is demoted',
  roleChangeRequestEffect('student', 'owner', {
    status: 'pending',
  }),
  'cancel',
);
check(
  'an open request is also cancelled when an owner becomes a student',
  roleChangeRequestEffect('owner', 'student', {
    status: 'ownerConfirmed',
  }),
  'cancel',
);
check(
  'a finished request is not changed by a role update',
  roleChangeRequestEffect('student', 'owner', {
    status: 'rejected',
  }),
  'keep',
);

// ---------------------------------------------------------------------------
section('the Razorpay signature verification');

const crypto = await import('node:crypto');
const sign = (secret, payload) =>
  crypto.createHmac('sha256', secret).update(payload).digest('hex');

const rzpOrderId = 'order_ABC123';
const rzpPaymentId = 'pay_XYZ789';
const rzpSecret = 'test_key_secret';
const checkoutSig = sign(rzpSecret, `${rzpOrderId}|${rzpPaymentId}`);

check(
  'a valid checkout signature is accepted',
  verifyRazorpayCheckoutSignature({
    orderId: rzpOrderId,
    paymentId: rzpPaymentId,
    signature: checkoutSig,
    keySecret: rzpSecret,
  }),
  true,
);
check(
  'a signature with uppercase hex is accepted',
  verifyRazorpayCheckoutSignature({
    orderId: rzpOrderId,
    paymentId: rzpPaymentId,
    signature: checkoutSig.toUpperCase(),
    keySecret: rzpSecret,
  }),
  true,
);
check(
  'a signature with the wrong secret is rejected',
  verifyRazorpayCheckoutSignature({
    orderId: rzpOrderId,
    paymentId: rzpPaymentId,
    signature: checkoutSig,
    keySecret: 'wrong_secret',
  }),
  false,
);
check(
  'a signature for another payment is rejected',
  verifyRazorpayCheckoutSignature({
    orderId: rzpOrderId,
    paymentId: 'pay_OTHER',
    signature: checkoutSig,
    keySecret: rzpSecret,
  }),
  false,
);
check(
  'a signature for another order is rejected',
  verifyRazorpayCheckoutSignature({
    orderId: 'order_OTHER',
    paymentId: rzpPaymentId,
    signature: checkoutSig,
    keySecret: rzpSecret,
  }),
  false,
);
check(
  'an empty checkout signature is rejected',
  verifyRazorpayCheckoutSignature({
    orderId: rzpOrderId,
    paymentId: rzpPaymentId,
    signature: '',
    keySecret: rzpSecret,
  }),
  false,
);
check(
  'a non-hex checkout signature is rejected',
  verifyRazorpayCheckoutSignature({
    orderId: rzpOrderId,
    paymentId: rzpPaymentId,
    signature: 'z'.repeat(64),
    keySecret: rzpSecret,
  }),
  false,
);

const webhookRaw = '{"event":"payment.captured", "payload":{"payment":{"entity":{"id":"pay_1"}}}}';
const webhookSecret = 'whsec_test';
const webhookSig = sign(webhookSecret, webhookRaw);
check(
  'a valid webhook signature over the raw body is accepted',
  verifyRazorpayWebhookSignature({
    rawBody: Buffer.from(webhookRaw, 'utf8'),
    signature: webhookSig,
    webhookSecret,
  }),
  true,
);
check(
  'a webhook signature over reserialized JSON is rejected',
  verifyRazorpayWebhookSignature({
    rawBody: Buffer.from(JSON.stringify(JSON.parse(webhookRaw)), 'utf8'),
    signature: webhookSig,
    webhookSecret,
  }),
  false,
);
check(
  'a webhook signature with the wrong secret is rejected',
  verifyRazorpayWebhookSignature({
    rawBody: Buffer.from(webhookRaw, 'utf8'),
    signature: webhookSig,
    webhookSecret: 'other_secret',
  }),
  false,
);
check(
  'a missing webhook signature is rejected',
  verifyRazorpayWebhookSignature({
    rawBody: Buffer.from(webhookRaw, 'utf8'),
    signature: undefined,
    webhookSecret,
  }),
  false,
);
check(
  'a missing webhook secret is rejected',
  verifyRazorpayWebhookSignature({
    rawBody: Buffer.from(webhookRaw, 'utf8'),
    signature: webhookSig,
    webhookSecret: '',
  }),
  false,
);

// Environment readers — restored afterwards so the test has no side effects.
const savedEnv = {
  keyId: process.env.RAZORPAY_KEY_ID,
  keySecret: process.env.RAZORPAY_KEY_SECRET,
  webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
  baseUrl: process.env.RAZORPAY_API_BASE_URL,
};
delete process.env.RAZORPAY_KEY_ID;
delete process.env.RAZORPAY_KEY_SECRET;
delete process.env.RAZORPAY_WEBHOOK_SECRET;
delete process.env.RAZORPAY_API_BASE_URL;

check('missing Razorpay keys are not configured', readRazorpayCredentials(), null);
check('missing webhook secret is not configured', readRazorpayWebhookSecret(), null);
check('the default API base URL is production', razorpayApiBaseUrl(), 'https://api.razorpay.com/v1');

process.env.RAZORPAY_KEY_ID = ' rzp_test_key ';
process.env.RAZORPAY_KEY_SECRET = ' secret ';
check('Razorpay keys are trimmed', readRazorpayCredentials(), {
  keyId: 'rzp_test_key',
  keySecret: 'secret',
});
process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
delete process.env.RAZORPAY_KEY_SECRET;
check('a key id without a secret is not configured', readRazorpayCredentials(), null);
process.env.RAZORPAY_WEBHOOK_SECRET = '  whsec ';
check('the webhook secret is trimmed', readRazorpayWebhookSecret(), 'whsec');
process.env.RAZORPAY_API_BASE_URL = 'http://127.0.0.1:9999/v1///';
check('a custom API base URL is normalized', razorpayApiBaseUrl(), 'http://127.0.0.1:9999/v1');

if (savedEnv.keyId === undefined) delete process.env.RAZORPAY_KEY_ID;
else process.env.RAZORPAY_KEY_ID = savedEnv.keyId;
if (savedEnv.keySecret === undefined) delete process.env.RAZORPAY_KEY_SECRET;
else process.env.RAZORPAY_KEY_SECRET = savedEnv.keySecret;
if (savedEnv.webhookSecret === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET;
else process.env.RAZORPAY_WEBHOOK_SECRET = savedEnv.webhookSecret;
if (savedEnv.baseUrl === undefined) delete process.env.RAZORPAY_API_BASE_URL;
else process.env.RAZORPAY_API_BASE_URL = savedEnv.baseUrl;

// ---------------------------------------------------------------------------
section('the platform fee amount');

check(
  'the fee uses the same rounding as the client',
  commissionFor(12345, 30),
  platformFeeFor(12345, 30),
);
check('a waived fee is zero', platformFeeFor(12345, 0), 0);
check(
  'the fee is rounded to whole rupees',
  platformFeeFor(1999, 30),
  600,
);

check(
  'adminReviewed is an active booking',
  isActiveBookingStatus('adminReviewed'),
  true,
);
check(
  'the legacy admin_reviewed spelling is an active booking',
  isActiveBookingStatus('admin_reviewed'),
  true,
);
check(
  'studentConfirmed is not an active booking',
  isActiveBookingStatus('studentConfirmed'),
  false,
);

// ---------------------------------------------------------------------------
section('the platform fee configuration');

check('a valid configured fee is accepted', parsePlatformFeePercentage('12.5'), 12.5);
check('a zero configured fee is accepted', parsePlatformFeePercentage('0'), 0);
check('a hundred percent configured fee is accepted', parsePlatformFeePercentage('100'), 100);
check('an empty configured fee uses the default', parsePlatformFeePercentage(''), 30);
check('a non-numeric configured fee uses the default', parsePlatformFeePercentage('NaN'), 30);
check('a negative configured fee uses the default', parsePlatformFeePercentage('-1'), 30);
check('a fee above 100 percent uses the default', parsePlatformFeePercentage('101'), 30);
check(
  'the agreed request terms are preserved',
  resolveAgreedTermsFromData(
    {
      commissionPercentageAtJoin: 18,
      platformFeePayer: 'student',
    },
    { commissionPercentage: 30, feePayer: 'owner' },
  ),
  { percentage: 18, payer: 'student' },
);
check(
  'a legacy request uses the settings snapshot',
  resolveAgreedTermsFromData(
    {},
    { commissionPercentage: 25, feePayer: 'student' },
  ),
  { percentage: 25, payer: 'student' },
);
check(
  'malformed settings fall back to safe defaults',
  resolveAgreedTermsFromData(
    { commissionPercentageAtJoin: 'invalid', platformFeePayer: 'invalid' },
    { commissionPercentage: 101, feePayer: 'invalid' },
  ),
  { percentage: 30, payer: 'owner' },
);

// ---------------------------------------------------------------------------
section('the App Check enforcement switch');

check(
  'App Check is disabled when the switch is missing',
  appCheckEnforcementRequested(undefined),
  false,
);
check(
  'App Check is disabled for an unknown switch value',
  appCheckEnforcementRequested('sometimes'),
  false,
);
check(
  'App Check is enabled by the true value',
  appCheckEnforcementRequested('true'),
  true,
);
check(
  'App Check is enabled by an upper-case true value',
  appCheckEnforcementRequested(' TRUE '),
  true,
);
check(
  'App Check is enabled by the numeric value',
  appCheckEnforcementRequested('1'),
  true,
);

// ---------------------------------------------------------------------------
section('the server-side minimum app version gate');

check('a dotted version is parsed', parseAppVersion('1.0.3'), [1, 0, 3]);
check(
  'a leading v and build metadata are ignored',
  parseAppVersion('v1.0.3+4'),
  [1, 0, 3],
);
check('a missing patch defaults to zero', parseAppVersion('1.2'), [1, 2, 0]);
check('four components are refused', parseAppVersion('1.0.3.4'), null);
check('a non-numeric version is refused', parseAppVersion('banana'), null);
check('a non-string version is refused', parseAppVersion(undefined), null);
check(
  'an older client is below the minimum',
  compareAppVersions('1.0.2', '1.0.3'),
  -1,
);
check('equal versions match', compareAppVersions('1.0.3', '1.0.3'), 0);
check(
  'a newer minor version is above an older patch',
  compareAppVersions('1.1.0', '1.0.9'),
  1,
);
check(
  'a malformed minimum fails open',
  compareAppVersions('1.0.2', 'not-a-version'),
  0,
);

check(
  'a raw request without an envelope is passed through',
  unwrapCallableRequest({ roomId: 'room-1' }),
  {
    payload: { roomId: 'room-1' },
    clientVersion: null,
    platform: null,
    wrapped: false,
  },
);
check(
  'a null raw request stays null',
  unwrapCallableRequest(null),
  { payload: null, clientVersion: null, platform: null, wrapped: false },
);
check(
  'the client envelope is stripped and parsed',
  unwrapCallableRequest({
    __dormdost: { clientVersion: ' 1.0.3 ', platform: 'iOS' },
    data: { roomId: 'room-1' },
  }),
  {
    payload: { roomId: 'room-1' },
    clientVersion: '1.0.3',
    platform: 'ios',
    wrapped: true,
  },
);
check(
  'an envelope with null callable data keeps null',
  unwrapCallableRequest({
    __dormdost: { clientVersion: '1.0.3', platform: 'android' },
    data: null,
  }),
  {
    payload: null,
    clientVersion: '1.0.3',
    platform: 'android',
    wrapped: true,
  },
);
check(
  'an unrecognised envelope is not unwrapped',
  unwrapCallableRequest({
    __unknown: { clientVersion: '1.0.4', platform: 'android' },
    data: { roomId: 'room-1' },
  }),
  {
    payload: {
      __unknown: { clientVersion: '1.0.4', platform: 'android' },
      data: { roomId: 'room-1' },
    },
    clientVersion: null,
    platform: null,
    wrapped: false,
  },
);
check(
  'the gate is disabled when no minimum is configured',
  decideClientVersion(undefined, null, {}),
  {
    allowed: true,
    minimumVersion: null,
    clientVersion: null,
    platform: null,
  },
);
check(
  'a missing version is rejected once a minimum is configured',
  decideClientVersion(undefined, null, { MIN_APP_VERSION: '1.0.3' }).allowed,
  false,
);
check(
  'an older client is rejected by the global minimum',
  decideClientVersion('1.0.2', 'android', { MIN_APP_VERSION: '1.0.3' })
    .allowed,
  false,
);
check(
  'a current client is accepted by the global minimum',
  decideClientVersion('1.0.3', 'android', { MIN_APP_VERSION: '1.0.3' })
    .allowed,
  true,
);
check(
  'a platform-specific minimum overrides the global one',
  decideClientVersion('1.0.2', 'ios', {
    MIN_APP_VERSION: '1.0.3',
    MIN_APP_VERSION_IOS: '1.0.2',
  }).allowed,
  true,
);
check(
  'another platform still follows the global minimum',
  decideClientVersion('1.0.2', 'android', {
    MIN_APP_VERSION: '1.0.3',
    MIN_APP_VERSION_IOS: '1.0.2',
  }).allowed,
  false,
);
check(
  'an invalid minimum configuration is ignored',
  minimumRequiredAppVersion(null, { MIN_APP_VERSION: 'latest' }),
  null,
);
check(
  'a raw legacy client cannot be matched to a platform-only minimum',
  decideClientVersion(null, null, { MIN_APP_VERSION_IOS: '1.0.3' }).allowed,
  true,
);

let updateGateErrorCode = null;
try {
  assertSupportedClientVersion('1.0.2', 'android', {
    MIN_APP_VERSION: '1.0.3',
  });
} catch (error) {
  updateGateErrorCode = error.code;
}
check(
  'the assertion throws failed-precondition',
  updateGateErrorCode,
  'failed-precondition',
);

// ---------------------------------------------------------------------------
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  console.log('failed checks:');
  for (const f of failures) console.log('  -', f);
  process.exit(1);
}
