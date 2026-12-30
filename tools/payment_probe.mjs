// Probe: what does the deployed server answer when both sides open the
// Razorpay payment sheet for a room with a small rent?
//
// It creates a throw-away student and owner, a listing with a valid minimum
// rent, runs the booking up to the payment and prints the **whole** answer of
// `createRazorpayOrder` for both parties — the Checkout session for the payer
// and the explanation for the other side. Everything it creates is removed
// again.
//
//   node tools/payment_probe.mjs

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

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
const STUDENT_EMAIL = `probe.student.${STAMP}@example.com`;
const OWNER_EMAIL = `probe.owner.${STAMP}@example.com`;
const PASSWORD = 'TmpProbe!2026x';
const STUDENT_PHONE = String(
  process.env.DORMDOST_SMOKE_PHONE_STUDENT || '+15555550104',
).trim();
const OWNER_PHONE = String(
  process.env.DORMDOST_SMOKE_PHONE_OWNER || '+15555550105',
).trim();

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

async function signUp(email) {
  const res = await identity('/accounts:signUp', {
    email,
    password: PASSWORD,
    returnSecureToken: true,
  });
  if (res.status !== 200) throw new Error(`signUp: ${JSON.stringify(res.json)}`);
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

async function fsWrite(oauth, docPath, fields) {
  const res = await fetch(`${BASE}/${docPath}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${oauth}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  return { status: res.status };
}

async function fsDelete(oauth, docPath) {
  const res = await fetch(`${BASE}/${docPath}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${oauth}` },
  });
  return res.status;
}

async function fsList(oauth, collection) {
  const res = await fetch(`${BASE}/${collection}?pageSize=300`, {
    headers: { Authorization: `Bearer ${oauth}` },
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = {}; }
  return json.documents || [];
}

function field(doc, key) {
  const v = (doc.fields || {})[key] || {};
  for (const kind of ['stringValue', 'doubleValue', 'booleanValue', 'integerValue']) {
    if (kind in v) return v[kind];
  }
  return null;
}

async function deleteUser(uid) {
  const token = await firebaseToken();
  // The project has to be part of the path.
  //
  // The endpoint without it (`/v1/accounts:delete`) belongs to the
  // **Identity Toolkit** of the consumer projects — it answered "400" and
  // the probe accounts stayed in the project after every run.
  const res = await fetch(`${AUTH}/projects/${PROJ}/accounts:delete`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ localId: uid }),
  });
  return res.status;
}

let oauth;
let student;
let owner;
const roomId = `PROBE-ROOM-${STAMP}`;
let requestId = null;
const razorpayOrderIds = new Set();
let paymentLinkId = null;

/// Cancels/closes a probe payment link or direct UPI QR at Razorpay so it
/// cannot be paid after the probe. Reads the live keys from the git-ignored
/// functions/.env and never prints them; missing keys are skipped (the link
/// expires on its own).
async function cancelRazorpayLink(linkId) {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const envPath = path.resolve(here, '..', 'functions', '.env');
    const env = {};
    for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (match) env[match[1]] = match[2].trim();
    }
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) return 'skipped';
    const auth = Buffer.from(
      `${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`,
    ).toString('base64');
    const endpoint = String(linkId).startsWith('qr_')
      ? `https://api.razorpay.com/v1/payments/qr_codes/${encodeURIComponent(linkId)}/close`
      : `https://api.razorpay.com/v1/payment_links/${encodeURIComponent(linkId)}/cancel`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}` },
    });
    return res.status;
  } catch (error) {
    return `error: ${error.message}`;
  }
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
  return fsWrite(oauth, `users/${account.uid}`, {
    uid: { stringValue: account.uid },
    email: { stringValue: account.email || '' },
    name: { stringValue: `Temporary ${role} payment probe` },
    role: { stringValue: role },
    roleClaimed: { booleanValue: true },
    isActive: { booleanValue: true },
    registrationCompleted: { booleanValue: true },
    createdAt: { timestampValue: now },
    updatedAt: { timestampValue: now },
    savedRooms: { arrayValue: { values: [] } },
  });
}

async function main() {
  assertAppCheckConfigured();
  oauth = await firebaseToken();

  student = await signUp(STUDENT_EMAIL);
  owner = await signUp(OWNER_EMAIL);
  console.log('student', student.uid, 'owner', owner.uid);

  await prepareLiveProfile(student, 'student');
  await prepareLiveProfile(owner, 'owner');

  // The phone challenge is completed with the real Firebase endpoint, the
  // server records the proof itself and publishes the signed claims. The
  // refreshed tokens therefore carry `dormDostVerifiedPhone`.
  const liveStudent = await prepareVerifiedPhoneIdentity({
    projectId: PROJ,
    apiKey: KEY,
    functionsBase: FN,
    uid: student.uid,
    email: STUDENT_EMAIL,
    password: PASSWORD,
    phoneNumber: STUDENT_PHONE,
  });
  const liveOwner = await prepareVerifiedPhoneIdentity({
    projectId: PROJ,
    apiKey: KEY,
    functionsBase: FN,
    uid: owner.uid,
    email: OWNER_EMAIL,
    password: PASSWORD,
    phoneNumber: OWNER_PHONE,
  });
  student.idToken = liveStudent.idToken;
  owner.idToken = liveOwner.idToken;

  const now = new Date().toISOString();
  await fsWrite(oauth, `rooms/${roomId}`, {
    roomId: { stringValue: roomId },
    ownerId: { stringValue: owner.uid },
    title: { stringValue: 'Probe listing' },
    description: { stringValue: 'throw away' },
    monthlyRent: { doubleValue: 4444 },
    securityDeposit: { doubleValue: 500 },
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

  const created = await call('createJoinRequest', student.idToken, { roomId });
  console.log('createJoinRequest', created.status, JSON.stringify(created.json).slice(0, 300));
  requestId = created.json?.result?.requestId || created.json?.requestId || null;

  const approved = await call('respondToJoinRequest', owner.idToken, {
    requestId,
    approve: true,
  });
  console.log('respondToJoinRequest', approved.status, JSON.stringify(approved.json).slice(0, 200));

  const confirmed = await call('confirmJoinAsStudent', student.idToken, { requestId });
  console.log('confirmJoinAsStudent', confirmed.status, JSON.stringify(confirmed.json).slice(0, 200));

  const studentSession = await call('createRazorpayOrder', student.idToken, {
    joinRequestId: requestId,
  });
  console.log('\n=== createRazorpayOrder (student) ===');
  console.log('HTTP', studentSession.status);
  console.log(JSON.stringify(studentSession.json, null, 2));
  const studentOrderId =
    studentSession.json?.result?.razorpayOrderId ||
    studentSession.json?.razorpayOrderId;
  if (studentOrderId) razorpayOrderIds.add(studentOrderId);

  const ownerSession = await call('createRazorpayOrder', owner.idToken, {
    joinRequestId: requestId,
  });
  console.log('\n=== createRazorpayOrder (owner) ===');
  console.log('HTTP', ownerSession.status);
  console.log(JSON.stringify(ownerSession.json, null, 2));
  const ownerOrderId =
    ownerSession.json?.result?.razorpayOrderId ||
    ownerSession.json?.razorpayOrderId;
  if (ownerOrderId) razorpayOrderIds.add(ownerOrderId);

  // The QR code option: a server-priced Razorpay Payment Link.
  const linkSession = await call('createRazorpayPaymentLink', student.idToken, {
    joinRequestId: requestId,
  });
  console.log('\n=== createRazorpayPaymentLink (student) ===');
  console.log('HTTP', linkSession.status);
  console.log(JSON.stringify(linkSession.json, null, 2));
  const linkResult = linkSession.json?.result || linkSession.json || {};
  paymentLinkId = linkResult.paymentLinkId || null;

  if (paymentLinkId) {
    const linkStatus = await call('checkRazorpayPaymentLink', student.idToken, {
      requestId,
      linkId: paymentLinkId,
    });
    console.log('\n=== checkRazorpayPaymentLink (student) ===');
    console.log('HTTP', linkStatus.status);
    console.log(JSON.stringify(linkStatus.json, null, 2));

    const ownerCheck = await call('checkRazorpayPaymentLink', owner.idToken, {
      requestId,
      linkId: paymentLinkId,
    });
    console.log('\n=== checkRazorpayPaymentLink (owner) ===');
    console.log('HTTP', ownerCheck.status);
    console.log(JSON.stringify(ownerCheck.json, null, 2));

    // The hosted page must present the payment as requested by DormDost, not
    // by the account holder's personal name (options.checkout.name).
    const shortUrl = String(linkResult.shortUrl || '');
    console.log('payment mode:', linkResult.paymentMode || '(unknown)');
    if (shortUrl.toLowerCase().startsWith('upi://pay?')) {
      const parsed = new URL(shortUrl);
      console.log(
        'direct UPI QR:',
        'pa=' + (parsed.searchParams.get('pa') || ''),
        'am=' + (parsed.searchParams.get('am') || ''),
        'pn=' + (parsed.searchParams.get('pn') || ''),
      );
    } else if (shortUrl) {
      try {
        const page = await fetch(shortUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
        });
        const html = await page.text();
        const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
        const title = titleMatch ? titleMatch[1].trim() : '';
        console.log('\n=== payment link page ===');
        console.log('HTTP', page.status, 'title:', title);
        console.log('shows DormDost in title:', /dormdost/i.test(title));
      } catch (error) {
        console.log('payment link page check failed:', error.message);
      }
    }
  }
}

async function cleanup() {
  console.log('\n--- cleanup ---');
  if (requestId) {
    await fsDelete(oauth, `joinRequests/${requestId}`);
    await fsDelete(oauth, `payments/${requestId}`);
  }
  for (const orderId of razorpayOrderIds) {
    await fsDelete(oauth, `razorpayOrders/${orderId}`);
  }
  if (paymentLinkId) {
    console.log('cancel payment link', paymentLinkId, await cancelRazorpayLink(paymentLinkId));
    await fsDelete(oauth, `razorpayPaymentLinks/${paymentLinkId}`);
  }
  await fsDelete(oauth, `rooms/${roomId}`);
  const notifs = await fsList(oauth, 'notifications');
  for (const doc of notifs) {
    const uid = field(doc, 'userId');
    if (uid === student?.uid || uid === owner?.uid) {
      await fsDelete(oauth, `notifications/${doc.name.split('/').pop()}`);
    }
  }
  if (student?.uid) console.log('delete student', await deleteUser(student.uid));
  if (owner?.uid) console.log('delete owner', await deleteUser(owner.uid));
}

main()
  .catch((e) => console.error('probe failed:', e.message))
  .finally(cleanup);
