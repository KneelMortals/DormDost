// Live end-to-end test of the StayServe booking / payment / notification /
// account-deletion flow against the DEPLOYED backend.
//
// It creates two throw-away accounts (a student and an owner), runs the
// whole flow and removes everything it created again.
//
//   node e2e_live.mjs
//
// Nothing of the real users is touched.

import path from 'path';
import { execFileSync } from 'node:child_process';

import { accessToken as cliAccessToken, refreshWithFirebaseCli } from './firebase_cli_token.mjs';

import { appCheckHeaders, assertAppCheckConfigured } from './app_check.mjs';
import { callableRequestBody } from './callable_envelope.mjs';
import { prepareVerifiedPhoneIdentity } from './live_test_identity.mjs';

const KEY = 'AIzaSyDXm8VBnXgwKHajc-0GRwVHb5mk95agIUM';
const PROJ = 'myfirstapp-fa30f52b';
const REGION = 'us-central1';
const AUTH = `https://identitytoolkit.googleapis.com/v1`;
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJ}/databases/(default)/documents`;
const FN = `https://${REGION}-${PROJ}.cloudfunctions.net`;

const STAMP = Date.now();
const STUDENT_EMAIL = `e2e.student.${STAMP}@example.com`;
const OWNER_EMAIL = `e2e.owner.${STAMP}@example.com`;
const PASSWORD = 'TmpE2E!2026x';
const OWNER_PHONE = String(
  process.env.STAYSERVE_SMOKE_PHONE_OWNER || '+15555550103',
).trim();

let pass = 0;
let fail = 0;
const failures = [];

function check(label, ok, detail = '') {
  if (ok) {
    pass++;
    console.log(`  PASS  ${label}${detail ? '  (' + detail + ')' : ''}`);
  } else {
    fail++;
    failures.push(label);
    console.log(`  FAIL  ${label}${detail ? '  (' + detail + ')' : ''}`);
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// The access token of the Firebase CLI — refreshed when it is old.
///
/// The refresh lives in `tools/firebase_cli_token.mjs`, so every tool of
/// the project uses the same one and the same store.
async function firebaseToken() {
  return cliAccessToken({
    cliFallback: () => refreshWithFirebaseCli(PROJ),
  });
}

async function identity(pathname, body) {
  const res = await fetch(`${AUTH}${pathname}?key=${KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

/** The admin endpoints of the Identity Toolkit — they need the OAuth token. */
async function adminIdentity(pathname, body) {
  const res = await fetch(`${AUTH}${pathname}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${await firebaseToken()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

/** The claims of an ID token. */
function claimsOf(idToken) {
  try {
    return JSON.parse(
      Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'),
    );
  } catch {
    return {};
  }
}

async function signUp(email) {
  const res = await identity('/accounts:signUp', {
    email,
    password: PASSWORD,
    returnSecureToken: true,
  });
  if (res.status !== 200) {
    throw new Error(`signUp failed: ${JSON.stringify(res.json).slice(0, 300)}`);
  }
  return {
    uid: res.json.localId,
    email,
    idToken: res.json.idToken,
    refreshToken: res.json.refreshToken || '',
  };
}

async function signIn(email) {
  const res = await identity('/accounts:signInWithPassword', {
    email,
    password: PASSWORD,
    returnSecureToken: true,
  });
  if (res.status !== 200) {
    throw new Error(`signIn failed: ${JSON.stringify(res.json).slice(0, 300)}`);
  }
  return {
    uid: res.json.localId,
    email,
    idToken: res.json.idToken,
    refreshToken: res.json.refreshToken || '',
  };
}

async function call(fnName, idToken, data) {
  const res = await fetch(`${FN}/${fnName}`, {
    method: 'POST',
    headers: appCheckHeaders({
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    }),
    body: JSON.stringify(callableRequestBody(data)),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

async function fsRead(oauth, docPath) {
  const res = await fetch(`${BASE}/${docPath}`, {
    headers: { Authorization: `Bearer ${oauth}` },
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

async function fsWrite(oauth, docPath, fields) {
  const res = await fetch(`${BASE}/${docPath}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${oauth}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

async function fsList(oauth, collection) {
  const res = await fetch(`${BASE}/${collection}?pageSize=300`, {
    headers: { Authorization: `Bearer ${oauth}` },
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, docs: json.documents || [] };
}

/** Reads a field out of a Firestore REST document. */
function field(doc, key) {
  if (!doc) return null;
  const v = (doc.fields || {})[key] || {};
  for (const kind of [
    'stringValue',
    'doubleValue',
    'booleanValue',
    'integerValue',
    'timestampValue',
  ]) {
    if (kind in v) return v[kind];
  }
  return null;
}

/** The error message of a callable that refused to run. */
function errorOf(res) {
  return (
    res.json?.error?.message ||
    res.json?.error?.status ||
    res.json?.raw ||
    JSON.stringify(res.json).slice(0, 200)
  );
}

// ---------------------------------------------------------------------------
// The test
// ---------------------------------------------------------------------------

let oauth;
let student;
let owner;
let roomId = `E2E-ROOM-${STAMP}`;
let roomId2 = `E2E-ROOM2-${STAMP}`;
let roomId3 = `E2E-ROOM3-${STAMP}`;
let roomId4 = `E2E-ROOM4-${STAMP}`;
let requestId = null;

/**
 * Who settles the platform fee.
 *
 * The admin can switch between "the owner pays" and "the student pays" in
 * Admin → Settings. The test used to assume "the owner pays" — so it
 * failed as soon as the switch was flipped in the production settings. The
 * setting is read now and the test follows it.
 */
async function readFeePayer() {
  const res = await fsRead(oauth, 'settings/platform');
  const payer = field(res.json, 'feePayer');
  return payer === 'student' ? 'student' : 'owner';
}

/**
 * Writes a throw-away listing of the owner.
 *
 * The test needs more than one room: the booking of the main room runs all
 * the way to an active booking, and the cancellation after the approval
 * needs a booking of its own.
 */
async function createRoom(id) {
  const now = new Date().toISOString();
  const write = await fsWrite(oauth, `rooms/${id}`, {
    roomId: { stringValue: id },
    ownerId: { stringValue: owner.uid },
    title: { stringValue: `E2E test listing ${id}` },
    description: { stringValue: 'A throw-away listing for the end-to-end test' },
    monthlyRent: { doubleValue: 10000 },
    securityDeposit: { doubleValue: 20000 },
    location: {
      mapValue: {
        fields: {
          address: { stringValue: 'MG Road' },
          city: { stringValue: 'Bengaluru' },
          state: { stringValue: 'Karnataka' },
          pincode: { stringValue: '560001' },
          latitude: { doubleValue: 12.9716 },
          longitude: { doubleValue: 77.5946 },
        },
      },
    },
    roomType: { stringValue: 'single' },
    furnishing: { stringValue: 'semi' },
    availableFrom: { timestampValue: now },
    amenities: { arrayValue: { values: [{ stringValue: 'WiFi' }] } },
    occupancy: { integerValue: '2' },
    currentOccupancy: { integerValue: '0' },
    genderPreference: { stringValue: 'any' },
    images: { arrayValue: {} },
    status: { stringValue: 'available' },
    createdAt: { timestampValue: now },
    updatedAt: { timestampValue: now },
  });
  return write;
}

/**
 * Prepares the server-owned role facts of a throw-away account.
 *
 * The phone facts are deliberately **not** written here. A number which an
 * administrator attaches is not a verification proof; the server only accepts
 * a number whose owner completed Firebase's own SMS challenge.
 */
async function prepareLiveProfile(account, role) {
  const now = new Date().toISOString();
  const fields = {
    uid: { stringValue: account.uid },
    email: { stringValue: account.email || '' },
    name: { stringValue: `Temporary ${role} e2e account` },
    role: { stringValue: role },
    roleClaimed: { booleanValue: true },
    isActive: { booleanValue: true },
    registrationCompleted: { booleanValue: true },
    createdAt: { timestampValue: now },
    updatedAt: { timestampValue: now },
    savedRooms: { arrayValue: { values: [] } },
  };
  return fsWrite(oauth, `users/${account.uid}`, fields);
}

async function main() {
  assertAppCheckConfigured();
  oauth = await firebaseToken();

  const feePayer = await readFeePayer();
  section(`the platform fee is paid by the ${feePayer}`);

  section('the throw-away accounts');
  student = await signUp(STUDENT_EMAIL);
  owner = await signUp(OWNER_EMAIL);
  check('the student account was created', !!student.uid, student.uid);
  check('the owner account was created', !!owner.uid, owner.uid);

  const ownerProfileWrite = await prepareLiveProfile(owner, 'owner');
  check(
    'the owner profile was prepared',
    ownerProfileWrite.status === 200,
    `HTTP ${ownerProfileWrite.status}`,
  );

  // The phone challenge is completed with the real Firebase endpoint, the
  // server records the proof itself and publishes the signed claims. The
  // refreshed token therefore carries `stayServeVerifiedPhone`.
  const liveOwner = await prepareVerifiedPhoneIdentity({
    projectId: PROJ,
    apiKey: KEY,
    functionsBase: FN,
    uid: owner.uid,
    email: OWNER_EMAIL,
    password: PASSWORD,
    phoneNumber: OWNER_PHONE,
  });
  owner.idToken = liveOwner.idToken;
  check(
    'the owner has a phone-verified session',
    liveOwner.idToken.length > 0,
    owner.uid,
  );

  // The student account is promoted to admin so that the admin-only
  // callables can be exercised. It is demoted again in the cleanup.
  console.log('  ... promoting the student account to admin');
  const promotion = execFileSync(
    'node',
    [path.join(process.cwd(), 'tools', 'make_admin.mjs'), '--uid', student.uid, '--role', 'admin'],
    { encoding: 'utf8', timeout: 180000 },
  );
  console.log(
    promotion
      .split('\n')
      .filter((line) => line.trim().startsWith('custom claims'))
      .join('\n'),
  );

  // The claim needs a moment: a token that is minted right after the write
  // still carries the old claims. Sign in again until the admin claim is
  // really in the token.
  //
  // The `onUserCreate` trigger of the server writes the claims of a fresh
  // account as well — and it may run *after* the promotion (the trigger is
  // asynchronous). It then takes the admin claim away again, so the
  // promotion is repeated until it sticks.
  let adminClaim = false;
  let lastClaims = {};
  for (let attempt = 0; attempt < 15; attempt++) {
    await new Promise((r) => setTimeout(r, 2000));
    student = await signIn(STUDENT_EMAIL);
    const claims = claimsOf(student.idToken);
    lastClaims = claims;
    if (claims.admin === true) {
      adminClaim = true;
      break;
    }

    // The claim was taken away again — promote the account once more.
    execFileSync(
      'node',
      [path.join(process.cwd(), 'tools', 'make_admin.mjs'), '--uid', student.uid, '--role', 'admin'],
      { encoding: 'utf8', timeout: 180000 },
    );
  }
  check(
    'the student account is an admin now',
    adminClaim,
    `claims: ${JSON.stringify(lastClaims).slice(0, 200)}`,
  );
  const studentProfileWrite = await prepareLiveProfile(student, 'admin');
  check(
    'the administrator has a completed live profile',
    studentProfileWrite.status === 200,
    `HTTP ${studentProfileWrite.status}`,
  );

  section('the listing of the owner');
  const write = await createRoom(roomId);
  check('the listing was written', write.status === 200, `HTTP ${write.status}`);

  const write2 = await createRoom(roomId2);
  check('the second listing was written', write2.status === 200, `HTTP ${write2.status}`);

  const write3 = await createRoom(roomId3);
  check('the third listing was written', write3.status === 200, `HTTP ${write3.status}`);

  const write4 = await createRoom(roomId4);
  check('the fourth listing was written', write4.status === 200, `HTTP ${write4.status}`);

  section('the booking request');
  const created = await call('createJoinRequest', student.idToken, { roomId });
  check('the student could request to join', created.status === 200, errorOf(created));
  requestId = created.json?.result?.requestId || created.json?.requestId || null;
  check('the request has an id', !!requestId, requestId || '');

  // The owner must not be able to book their own room.
  const ownRoom = await call('createJoinRequest', owner.idToken, { roomId });
  check(
    'the owner cannot book their own room',
    ownRoom.status !== 200,
    errorOf(ownRoom),
  );

  section('the review and the address are locked before the approval');
  // The request is still `pending` — the owner has not accepted it yet.
  const earlyReview = await call('submitRoomReview', student.idToken, {
    roomId,
    rating: 5,
    comment: 'Too early',
  });
  check(
    'a student cannot review a room before the approval',
    earlyReview.status !== 200,
    errorOf(earlyReview),
  );

  const earlyVisit = await call('getRoomVisitDetails', student.idToken, { roomId });
  check(
    'a student cannot see the address before the approval',
    earlyVisit.status !== 200,
    errorOf(earlyVisit),
  );

  const ownerReview = await call('submitRoomReview', owner.idToken, {
    roomId,
    rating: 1,
    comment: 'My own room',
  });
  check(
    'the owner cannot review their own room',
    ownerReview.status !== 200,
    errorOf(ownerReview),
  );

  section('the notifications of the request');
  let notifs = await fsList(oauth, 'notifications');
  const forOwner = notifs.docs.filter((d) => field(d, 'userId') === owner.uid);
  const forStudent = notifs.docs.filter((d) => field(d, 'userId') === student.uid);
  check('the owner was notified', forOwner.length > 0, `${forOwner.length} notification(s)`);
  check('the student was notified', forStudent.length > 0, `${forStudent.length} notification(s)`);

  section('the approval of the owner');
  const approved = await call('respondToJoinRequest', owner.idToken, {
    requestId,
    approve: true,
  });
  check('the owner could approve', approved.status === 200, errorOf(approved));

  let request = (await fsRead(oauth, `joinRequests/${requestId}`)).json;
  check(
    'the request is owner confirmed',
    field(request, 'status') === 'ownerConfirmed',
    field(request, 'status'),
  );
  check(
    'the fee is not paid yet',
    field(request, 'advancePaid') === false,
    String(field(request, 'advancePaid')),
  );
  check(
    `the platform fee is paid by the ${feePayer}`,
    field(request, 'platformFeePayer') === feePayer,
    field(request, 'platformFeePayer'),
  );

  section('the address and the review after the approval');
  // The owner accepted the request — from now on the student knows where
  // the room is and may review it.
  const visit = await call('getRoomVisitDetails', student.idToken, { roomId });
  check('the student gets the address', visit.status === 200, errorOf(visit));
  const visitData = visit.json?.result || visit.json || {};
  check(
    'the address is the one of the listing',
    String(visitData.address || '').includes('MG Road'),
    String(visitData.address),
  );
  check(
    'the full address is made up of all the parts',
    String(visitData.fullAddress || '').includes('Bengaluru') &&
      String(visitData.fullAddress || '').includes('560001'),
    String(visitData.fullAddress),
  );
  check(
    'the coordinates come with the address',
    Number(visitData.latitude) === 12.9716 &&
      Number(visitData.longitude) === 77.5946,
    `${visitData.latitude},${visitData.longitude}`,
  );

  const ownerVisit = await call('getRoomVisitDetails', owner.idToken, { roomId });
  check(
    'the owner does not need the visit details',
    ownerVisit.status !== 200,
    errorOf(ownerVisit),
  );

  const review = await call('submitRoomReview', student.idToken, {
    roomId,
    rating: 5,
    comment: 'The room is bright and the rent is fair',
  });
  check('the student can review the room now', review.status === 200, errorOf(review));

  const reviewId = `REV-${roomId}-${student.uid}`;
  let reviewDoc = (await fsRead(oauth, `roomReviews/${reviewId}`)).json;
  check('the review was written', !!field(reviewDoc, 'reviewId'), field(reviewDoc, 'reviewId'));
  check('the rating was stored', Number(field(reviewDoc, 'rating')) === 5, String(field(reviewDoc, 'rating')));
  check(
    'the review belongs to the student',
    field(reviewDoc, 'studentId') === student.uid,
    field(reviewDoc, 'studentId'),
  );
  check(
    // The id of the booking request is the internal bookkeeping of the
    // booking — it is not part of the public review.
    'the review does not leak the booking request',
    !field(reviewDoc, 'joinRequestId'),
    field(reviewDoc, 'joinRequestId'),
  );

  const ownerReviews = await call('submitRoomReview', owner.idToken, {
    roomId,
    rating: 1,
    comment: 'My own room',
  });
  check(
    'the owner cannot review their own room',
    ownerReviews.status !== 200,
    errorOf(ownerReviews),
  );

  const badRating = await call('submitRoomReview', student.idToken, {
    roomId,
    rating: 9,
    comment: 'Too good to be true',
  });
  check('a rating out of range is refused', badRating.status !== 200, errorOf(badRating));

  const longComment = await call('submitRoomReview', student.idToken, {
    roomId,
    rating: 4,
    comment: 'x'.repeat(501),
  });
  check('a comment that is too long is refused', longComment.status !== 200, errorOf(longComment));

  // A second review **replaces** the first one — a student has one review
  // per room.
  const secondReview = await call('submitRoomReview', student.idToken, {
    roomId,
    rating: 4,
    comment: 'Still a good room',
  });
  check('the review can be changed', secondReview.status === 200, errorOf(secondReview));
  reviewDoc = (await fsRead(oauth, `roomReviews/${reviewId}`)).json;
  check(
    'there is still only one review of the student',
    Number(field(reviewDoc, 'rating')) === 4,
    String(field(reviewDoc, 'rating')),
  );

  const reviewNotifs = (await fsList(oauth, 'notifications')).docs.filter(
    (d) => field(d, 'userId') === owner.uid && field(d, 'type') === 'review',
  );
  check(
    'the owner was told about the review',
    reviewNotifs.length > 0,
    `${reviewNotifs.length} notification(s)`,
  );

  const deletedReview = await call('deleteRoomReview', student.idToken, { roomId });
  check('the student can take the review back', deletedReview.status === 200, errorOf(deletedReview));
  const goneReview = await fsRead(oauth, `roomReviews/${reviewId}`);
  check('the review is gone', goneReview.status === 404, `HTTP ${goneReview.status}`);

  section('the student confirms the booking');
  const confirmed = await call('confirmJoinAsStudent', student.idToken, {
    requestId,
  });
  check('the student confirmed the booking', confirmed.status === 200, errorOf(confirmed));
  request = (await fsRead(oauth, `joinRequests/${requestId}`)).json;
  check(
    'the request is student confirmed',
    field(request, 'status') === 'studentConfirmed',
    field(request, 'status'),
  );

  section('the Razorpay checkout option on both sides');
  const ownerSession = await call('createRazorpayOrder', owner.idToken, {
    joinRequestId: requestId,
  });
  check('the owner can open the checkout sheet', ownerSession.status === 200, errorOf(ownerSession));
  const ownerData = ownerSession.json?.result || ownerSession.json || {};
  check(
    `the owner ${feePayer === 'owner' ? 'has to pay' : 'does not have to pay'}`,
    ownerData.youPay === (feePayer === 'owner'),
    String(ownerData.youPay),
  );
  check(
    `the student ${feePayer === 'student' ? 'has to pay' : 'does not have to pay'}`,
    ownerData.studentPays === (feePayer === 'student'),
    String(ownerData.studentPays),
  );
  check(
    'the amount is 30% of the rent',
    Number(ownerData.amount) === 3000,
    String(ownerData.amount),
  );
  check(
    'the fee percentage is the agreed 30%',
    Number(ownerData.feePercentage) === 30,
    String(ownerData.feePercentage),
  );
  check(
    'the sheet does not expose a UPI payee',
    ownerData.payeeVpa === undefined && ownerData.uri === undefined,
    String(ownerData.payeeVpa),
  );

  const studentSession = await call('createRazorpayOrder', student.idToken, {
    joinRequestId: requestId,
  });
  check('the student can open the checkout sheet too', studentSession.status === 200, errorOf(studentSession));
  const studentData = studentSession.json?.result || studentSession.json || {};
  check(
    `the student ${feePayer === 'student' ? 'has to pay' : 'does not have to pay'}`,
    studentData.youPay === (feePayer === 'student'),
    String(studentData.youPay),
  );

  const payerData = feePayer === 'owner' ? ownerData : studentData;
  const payerSession = feePayer === 'owner' ? owner : student;
  const otherData = feePayer === 'owner' ? studentData : ownerData;
  check(
    'the payer receives a Razorpay key id',
    typeof payerData.keyId === 'string' && payerData.keyId.startsWith('rzp_'),
    String(payerData.keyId).slice(0, 12),
  );
  check(
    'the payer receives a Razorpay order id',
    typeof payerData.razorpayOrderId === 'string' &&
      payerData.razorpayOrderId.startsWith('order_'),
    String(payerData.razorpayOrderId),
  );
  check(
    'the checkout charges the fee in paise',
    Number(payerData.amountPaise) === 300000,
    String(payerData.amountPaise),
  );
  check('the checkout uses INR', payerData.currency === 'INR', String(payerData.currency));
  check('the checkout is for StayServe', payerData.name === 'StayServe', String(payerData.name));
  check(
    'the checkout notes carry the request id',
    payerData.notes?.requestId === requestId,
    JSON.stringify(payerData.notes || null),
  );
  check(
    'the checkout description names the fee percentage',
    String(payerData.description || '').includes('30%'),
    String(payerData.description),
  );
  check(
    'the non-paying side gets no checkout order',
    otherData.youPay === false && !otherData.razorpayOrderId && !otherData.keyId,
    `${otherData.youPay} ${otherData.razorpayOrderId} ${otherData.keyId}`,
  );

  const orderId = payerData.razorpayOrderId;
  const orderDoc = (await fsRead(oauth, `razorpayOrders/${orderId}`)).json;
  check(
    'the server recorded the Razorpay order mapping',
    !!field(orderDoc, 'orderId'),
    field(orderDoc, 'orderId'),
  );
  check(
    'the order mapping stores the amount in paise',
    Number(field(orderDoc, 'amountPaise')) === 300000,
    String(field(orderDoc, 'amountPaise')),
  );
  check(
    'the order mapping stores the request id',
    field(orderDoc, 'requestId') === requestId,
    field(orderDoc, 'requestId'),
  );
  check(
    'the order mapping stores the payer',
    field(orderDoc, 'payer') === feePayer,
    field(orderDoc, 'payer'),
  );

  request = (await fsRead(oauth, `joinRequests/${requestId}`)).json;
  check(
    'the booking is not active before the payment is captured',
    field(request, 'status') === 'studentConfirmed',
    field(request, 'status'),
  );
  check(
    'the request records the pending payment status',
    field(request, 'advancePaymentStatus') === 'pending',
    field(request, 'advancePaymentStatus'),
  );
  const pendingPayment = (await fsRead(oauth, `payments/${requestId}`)).json;
  check(
    'the payment record is pending',
    field(pendingPayment, 'status') === 'pending',
    field(pendingPayment, 'status'),
  );
  check(
    'the payment record uses Razorpay',
    field(pendingPayment, 'method') === 'razorpay',
    field(pendingPayment, 'method'),
  );
  check(
    'the payment record points at the Razorpay order',
    field(pendingPayment, 'razorpayOrderId') === orderId,
    field(pendingPayment, 'razorpayOrderId'),
  );

  const retrySession = await call('createRazorpayOrder', payerSession.idToken, {
    joinRequestId: requestId,
  });
  const retryData = retrySession.json?.result || retrySession.json || {};
  check(
    'a second checkout reuses the same order',
    retryData.razorpayOrderId === orderId,
    String(retryData.razorpayOrderId),
  );

  section('a pending checkout does not block a cancellation');
  const pendingCancel = await call('cancelJoinRequest', student.idToken, {
    requestId,
    reason: 'Changed my mind before paying',
  });
  check(
    'the student can cancel a booking with a pending checkout',
    pendingCancel.status === 200,
    errorOf(pendingCancel),
  );
  request = (await fsRead(oauth, `joinRequests/${requestId}`)).json;
  check(
    'the cancelled request is cancelled',
    field(request, 'status') === 'cancelled',
    field(request, 'status'),
  );
  const cancelledPayment = (await fsRead(oauth, `payments/${requestId}`)).json;
  check(
    'the pending payment stays pending after the cancellation',
    field(cancelledPayment, 'status') === 'pending',
    field(cancelledPayment, 'status'),
  );
  const cancelledCheckout = await call('createRazorpayOrder', payerSession.idToken, {
    joinRequestId: requestId,
  });
  check(
    'a cancelled booking cannot be checked out again',
    cancelledCheckout.status !== 200 && errorOf(cancelledCheckout).includes('cancelled'),
    errorOf(cancelledCheckout),
  );

  section('the admin cannot approve an unpaid booking');
  const created4 = await call('createJoinRequest', student.idToken, { roomId: roomId4 });
  check('the student could request the fourth room', created4.status === 200, errorOf(created4));
  const requestId4 = created4.json?.result?.requestId || created4.json?.requestId || null;
  const approved4 = await call('respondToJoinRequest', owner.idToken, {
    requestId: requestId4,
    approve: true,
  });
  check('the owner could approve the fourth request', approved4.status === 200, errorOf(approved4));
  const confirmed4 = await call('confirmJoinAsStudent', student.idToken, {
    requestId: requestId4,
  });
  check('the student confirmed the fourth booking', confirmed4.status === 200, errorOf(confirmed4));
  const adminApprove = await call('adminReviewRequest', student.idToken, {
    requestId: requestId4,
    approve: true,
  });
  check(
    'the admin cannot approve an unpaid booking',
    adminApprove.status !== 200 &&
      errorOf(adminApprove).includes('confirmed automatically'),
    errorOf(adminApprove),
  );
  const reviewedByNormalUser = await call('adminReviewRequest', owner.idToken, {
    requestId: requestId4,
    approve: true,
  });
  check(
    'a normal user cannot review a request',
    reviewedByNormalUser.status !== 200,
    errorOf(reviewedByNormalUser),
  );
  const request4 = (await fsRead(oauth, `joinRequests/${requestId4}`)).json;
  check(
    'the unpaid booking stayed student confirmed',
    field(request4, 'status') === 'studentConfirmed',
    field(request4, 'status'),
  );
  const cancel4 = await call('cancelJoinRequest', student.idToken, {
    requestId: requestId4,
    reason: 'Done with the admin review check',
  });
  check('the fourth request can be cancelled', cancel4.status === 200, errorOf(cancel4));

  section('the student cancels a booking the owner accepted');
  // A second booking — the first one was already paid for; this one is
  // cancelled after the owner accepted it.
  const created2 = await call('createJoinRequest', student.idToken, { roomId: roomId2 });
  check('the student could request the second room', created2.status === 200, errorOf(created2));
  const requestId2 = created2.json?.result?.requestId || created2.json?.requestId || null;

  const approved2 = await call('respondToJoinRequest', owner.idToken, {
    requestId: requestId2,
    approve: true,
  });
  check('the owner could approve the second request', approved2.status === 200, errorOf(approved2));

  let request2 = (await fsRead(oauth, `joinRequests/${requestId2}`)).json;
  check(
    'the second request is owner confirmed',
    field(request2, 'status') === 'ownerConfirmed',
    field(request2, 'status'),
  );

  const cancelled2 = await call('cancelJoinRequest', student.idToken, {
    requestId: requestId2,
    reason: 'Found something closer',
  });
  check(
    'the student can cancel a booking the owner accepted',
    cancelled2.status === 200,
    errorOf(cancelled2),
  );

  request2 = (await fsRead(oauth, `joinRequests/${requestId2}`)).json;
  check(
    'the request is cancelled',
    field(request2, 'status') === 'cancelled',
    field(request2, 'status'),
  );
  check(
    'the cancellation is recorded',
    !!field(request2, 'cancelledAt'),
    String(field(request2, 'cancelledAt')),
  );
  check(
    'the reason of the cancellation is recorded',
    field(request2, 'cancellationReason') === 'Found something closer',
    String(field(request2, 'cancellationReason')),
  );

  const cancelNotifs = (await fsList(oauth, 'notifications')).docs.filter(
    (d) => field(d, 'userId') === owner.uid &&
      String(field(d, 'title') || '').toLowerCase().includes('cancelled'),
  );
  check(
    'the owner was told about the cancellation',
    cancelNotifs.length > 0,
    `${cancelNotifs.length} notification(s)`,
  );

  const cancelledAgain = await call('cancelJoinRequest', student.idToken, {
    requestId: requestId2,
  });
  check(
    'the booking cannot be cancelled twice',
    cancelledAgain.status !== 200,
    errorOf(cancelledAgain),
  );

  const paidCancelled = await call('createRazorpayOrder', student.idToken, {
    joinRequestId: requestId2,
  });
  check(
    'a cancelled booking cannot be checked out',
    paidCancelled.status !== 200,
    errorOf(paidCancelled),
  );

  section('the owner cancels a booking they accepted');
  const created3 = await call('createJoinRequest', student.idToken, { roomId: roomId3 });
  check('the student could request the third room', created3.status === 200, errorOf(created3));
  const requestId3 = created3.json?.result?.requestId || created3.json?.requestId || null;

  const approved3 = await call('respondToJoinRequest', owner.idToken, {
    requestId: requestId3,
    approve: true,
  });
  check('the owner could approve the third request', approved3.status === 200, errorOf(approved3));

  const cancelled3 = await call('cancelJoinRequest', owner.idToken, {
    requestId: requestId3,
    reason: 'The room is taken',
  });
  check(
    'the owner can cancel a booking they accepted',
    cancelled3.status === 200,
    errorOf(cancelled3),
  );

  const request3 = (await fsRead(oauth, `joinRequests/${requestId3}`)).json;
  check(
    'the third request is cancelled',
    field(request3, 'status') === 'cancelled',
    field(request3, 'status'),
  );

  const strangerCancel = await call('cancelJoinRequest', owner.idToken, {
    requestId: requestId,
  });
  check(
    'the owner cannot cancel a booking after it was already cancelled',
    strangerCancel.status !== 200,
    errorOf(strangerCancel),
  );

  section('the account deletion needs the admin');
  const denied = await call('scheduleUserDeletion', owner.idToken, {
    uid: owner.uid,
    days: 7,
  });
  check(
    'a normal user cannot delete an account',
    denied.status !== 200,
    errorOf(denied),
  );

  section('the seven day delay');
  const scheduled = await call('scheduleUserDeletion', student.idToken, {
    uid: owner.uid,
    days: 7,
  });
  check('the admin scheduled the deletion', scheduled.status === 200, errorOf(scheduled));

  const scheduledData = scheduled.json?.result || scheduled.json || {};
  const deleteAfter = new Date(scheduledData.deleteAfter || 0);
  const days = Math.round((deleteAfter.getTime() - Date.now()) / (24 * 3600 * 1000));
  check('the account is deleted in seven days', days === 7, `${days} day(s)`);

  let ownerProfile = (await fsRead(oauth, `users/${owner.uid}`)).json;
  check(
    'the profile is marked for deletion',
    field(ownerProfile, 'deletionScheduled') === true,
    String(field(ownerProfile, 'deletionScheduled')),
  );
  check(
    'the profile says when it is deleted',
    !!field(ownerProfile, 'deleteAfter'),
    field(ownerProfile, 'deleteAfter'),
  );
  check(
    'the account is disabled right away',
    field(ownerProfile, 'isActive') === false,
    String(field(ownerProfile, 'isActive')),
  );

  const accounts = await adminIdentity(`/projects/${PROJ}/accounts:lookup`, {
    localId: [owner.uid],
  });
  check(
    'the Auth account is disabled',
    accounts.json?.users?.[0]?.disabled === true,
    String(accounts.json?.users?.[0]?.disabled),
  );

  notifs = await fsList(oauth, 'notifications');
  const deletionNotices = notifs.docs.filter(
    (d) => field(d, 'userId') === owner.uid &&
      String(field(d, 'title') || '').includes('deleted'),
  );
  check(
    'the user was told about the deletion',
    deletionNotices.length > 0,
    `${deletionNotices.length} notification(s)`,
  );

  section('the cancellation of the deletion');
  const cancelled = await call('cancelUserDeletion', student.idToken, {
    uid: owner.uid,
  });
  check('the admin cancelled the deletion', cancelled.status === 200, errorOf(cancelled));

  ownerProfile = (await fsRead(oauth, `users/${owner.uid}`)).json;
  check(
    'the profile is not marked for deletion any more',
    field(ownerProfile, 'deletionScheduled') === false,
    String(field(ownerProfile, 'deletionScheduled')),
  );
  check(
    'the account is active again',
    field(ownerProfile, 'isActive') === true,
    String(field(ownerProfile, 'isActive')),
  );

  section('the cleanup');
  const deletedOwner = await call('deleteUserCompletely', student.idToken, {
    uid: owner.uid,
  });
  check('the owner account was deleted', deletedOwner.status === 200, errorOf(deletedOwner));

  const gone = await fsRead(oauth, `users/${owner.uid}`);
  check('the profile of the owner is gone', gone.status === 404, `HTTP ${gone.status}`);

  const goneRoom = await fsRead(oauth, `rooms/${roomId}`);
  check('the listing of the owner is gone', goneRoom.status === 404, `HTTP ${goneRoom.status}`);

  const selfDelete = await call('deleteUserCompletely', student.idToken, {
    uid: student.uid,
  });
  check(
    'the admin cannot delete their own account',
    selfDelete.status !== 200,
    errorOf(selfDelete),
  );

  // The last test account is removed with the REST API.
  await adminIdentity(`/projects/${PROJ}/accounts:delete`, {
    localId: student.uid,
  });
  const studentProfile = await fsRead(oauth, `users/${student.uid}`);
  if (studentProfile.status === 200) {
    // The trigger may not have run yet — wait a moment and look again.
    await new Promise((r) => setTimeout(r, 8000));
    const again = await fsRead(oauth, `users/${student.uid}`);
    if (again.status === 200) {
      // Remove it with the CLI, which ignores the rules.
      try {
        execFileSync(
          'firebase',
          ['firestore:delete', `users/${student.uid}`, '--project', PROJ, '--force', '--quiet'],
          { stdio: 'ignore', timeout: 180000 },
        );
      } catch {
        // Not fatal — the report shows what is left.
      }
    }
  }
  console.log('  ... the test accounts are gone');
}

// ---------------------------------------------------------------------------
// The cleanup runs even when the test fails halfway through.
// ---------------------------------------------------------------------------
async function cleanup() {
  console.log('\n=== the emergency cleanup ===');
  try {
    const accounts = await adminIdentity(`/projects/${PROJ}/accounts:query`, {
      returnUserInfo: true,
      maxResults: 1000,
    });
    const mine = (accounts.json?.userInfo || []).filter((u) =>
      (u.email || '').startsWith('e2e.student.') ||
      (u.email || '').startsWith('e2e.owner.'),
    );
    for (const account of mine) {
      // The delete of the Auth account triggers the cleanup of the data.
      const res = await adminIdentity(`/projects/${PROJ}/accounts:delete`, {
        localId: account.localId,
      });
      console.log(`  deleted ${account.email} -> HTTP ${res.status}`);
    }
    // The documents the trigger may have missed.
    for (const collection of [
      'rooms',
      'joinRequests',
      'payments',
      'razorpayOrders',
      'paymentRefunds',
      'commissionInvoices',
      'notifications',
      'roomReviews',
    ]) {
      const listed = await fsList(oauth, collection);
      for (const doc of listed.docs) {
        const id = doc.name.split('/').pop();
        const data = doc.fields || {};
        const isMine =
          JSON.stringify(data).includes('E2E') ||
          field(doc, 'ownerId') === owner?.uid ||
          field(doc, 'studentId') === student?.uid ||
          field(doc, 'userId') === owner?.uid ||
          field(doc, 'userId') === student?.uid ||
          field(doc, 'roomId') === roomId ||
          field(doc, 'roomId') === roomId2 ||
          field(doc, 'roomId') === roomId3 ||
          field(doc, 'roomId') === roomId4;
        if (!isMine) continue;
        await fetch(`${BASE}/${collection}/${id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${oauth}` },
        });
        console.log(`  deleted ${collection}/${id}`);
      }
    }
  } catch (error) {
    console.log('  the cleanup failed:', error.message);
  }
}

main()
  .then(async () => {
    await cleanup();
    console.log(`\n${pass} passed, ${fail} failed`);
    if (fail) {
      console.log('failed checks:');
      for (const f of failures) console.log('  -', f);
      process.exit(1);
    }
  })
  .catch(async (error) => {
    console.error('\nFAILED:', error.message);
    await cleanup();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(1);
  });
