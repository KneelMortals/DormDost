import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// verifiedPhone.js opens the default Firebase app when it is imported. The
// unit test never touches Firestore, so the emulator host is only a harmless
// placeholder that keeps the Admin SDK from looking for production
// credentials.
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || 'demo-verified-phone-unit';
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: process.env.GCLOUD_PROJECT });
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:65535';

const require = createRequire(import.meta.url);
const {
  VERIFIED_PHONE_CLAIM,
  LEGACY_VERIFIED_PHONE_CLAIM,
  claimedVerifiedPhone,
  verifiedPhoneForUser,
} = require(path.join(ROOT, 'lib', 'verifiedPhone.js'));

const LIVE = '+919876500001';

test('legacy StayServe claim is accepted as a migration source', () => {
  const user = {
    phoneNumber: LIVE,
    customClaims: { [LEGACY_VERIFIED_PHONE_CLAIM]: LIVE },
  };
  assert.equal(verifiedPhoneForUser(user), LIVE);
  assert.equal(claimedVerifiedPhone(user), '');
});

test('durable proof promotes a missing verified-phone claim', () => {
  const user = { phoneNumber: LIVE, customClaims: { role: 'student' } };
  assert.equal(verifiedPhoneForUser(user, LIVE), LIVE);
  assert.equal(claimedVerifiedPhone(user), '');
});

test('a proof or legacy claim for another number is rejected', () => {
  assert.equal(
    verifiedPhoneForUser(
      { phoneNumber: LIVE, customClaims: { [LEGACY_VERIFIED_PHONE_CLAIM]: '+919876599999' } },
      '+919876599999',
    ),
    '',
  );
});

test('the new claim is honoured only while it matches the live phone', () => {
  const user = {
    phoneNumber: LIVE,
    customClaims: { [VERIFIED_PHONE_CLAIM]: LIVE },
  };
  assert.equal(claimedVerifiedPhone(user), LIVE);
  assert.equal(verifiedPhoneForUser(user), LIVE);
  assert.equal(
    claimedVerifiedPhone({
      phoneNumber: '+919876500002',
      customClaims: { [VERIFIED_PHONE_CLAIM]: LIVE },
    }),
    '',
  );
});
