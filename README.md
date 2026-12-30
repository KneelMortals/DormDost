# DormDost

A Flutter + Firebase app that connects **students** looking for a room with
**room owners** who have one. Students search listings, contact owners over
chat, request a booking and pay the platform fee through Razorpay. Owners
manage their listings, accept requests and settle the platform fee. Admins
manage users, listings and the platform fee; payments are confirmed
automatically by Razorpay.

**Live:** [dormdost.com](https://dormdost.com) · **Latest release:** [v1.0.11](https://github.com/KneelMortals/DormDost/releases/latest) — Android App Bundle and split APKs

---

## Stack

| Part | Technology |
|------|------------|
| App | Flutter 3.50 (Dart 3.14), Riverpod, go_router |
| Backend | Firebase Auth, Cloud Firestore, Cloud Storage, Cloud Functions (Node 22, `us-central1`) |
| Payments | Razorpay Payment Links (QR code) and Razorpay Checkout on Android, iOS and web — live in production; orders, links, fees and settlement are server-owned |
| Project | `myfirstapp-fa30f52b` |

---

## Getting started

```bash
flutter pub get
flutter run                       # debug on a connected device
flutter build apk --release --split-per-abi
```

The split build writes distributable ABIs below
`build/app/outputs/flutter-apk/` (for example `app-arm64-v8a-release.apk`).
Do not publish the universal APK: it contains every ABI and exceeds the
40 MB per-device delivery limit. The Play Store artifact is the app bundle:

```bash
flutter build appbundle --release
```

The root package contains the Firebase CLI used by the local emulator and
security-rules suites. The Cloud Functions are a separate package:

```bash
npm ci                           # Firebase CLI and rules-test tooling
cd functions
npm ci
npm run build                    # tsc — also runs automatically on deploy
```

---

## Roles

| Role | What it can do |
|------|----------------|
| `student` | search and save rooms, contact owners, request a booking, pay the platform fee through Razorpay when they are the payer (paying confirms the booking) |
| `owner` | list rooms, accept/reject requests, see invoices, pay the platform fee through Razorpay when they are the payer |
| `admin` | manage users, rooms, requests and commission invoices (including marking an outstanding or legacy invoice paid or cancelled), configure the platform fee and the launch areas; platform-fee payments are confirmed automatically by Razorpay |

A user picks `student` or `owner` during sign-up. **`admin` can never be
self-assigned** — the sign-up function only accepts the other two, the
`setUserRole` callable only answers to an existing admin, and the Firestore
rules deny **every** client write to the `role` field: the role is
server-owned.

### Promoting somebody to admin

The first admin has to be granted out of band. A helper script does it:

```bash
firebase login                   # only `firebase login` is needed — no service-account key

node tools/make_admin.mjs --list                     # who is an admin right now?
node tools/make_admin.mjs --email you@example.com    # promote
node tools/make_admin.mjs --email you@example.com --role student   # demote
```

It writes both halves of the role — the custom claim
`{"role":"admin","admin":true}` in Firebase Auth **and** `users/{uid}.role`
in Firestore — because the claim decides what the rules allow and the profile
field decides what the app shows. The live profile is the source of truth for
every server-side check, so a demoted admin loses the access immediately even
if the old token still carries the claim.

> The promoted user has to **sign out and sign in again**; the ID token that
> is already in the app still carries the old claims.

Full details, including the security notes, are in
[`DEPLOYMENT.md`](DEPLOYMENT.md#8-promoting-a-user-to-admin).

---

## The money flow

The platform takes its cut **once**, on the **first payment** of a booking.
After that the rent is settled directly between the student and the owner.

```
student requests room     → joinRequests.status = pending
owner accepts             → joinRequests.status = ownerConfirmed
                            (the platform fee is payable now — paying IS
                            the student's confirmation)
payer starts payment       → createRazorpayOrder (Checkout)
                            or createRazorpayPaymentLink (QR code)
                            payments.status = pending
Razorpay captures payment → verifyRazorpayPayment, checkRazorpayPaymentLink,
                            razorpayWebhook and/or reconcileRazorpayPaymentLinks
                            payments.status = verified
                            joinRequests.status = adminReviewed
                            commission invoice marked paid and room occupancy incremented
```

**No administrator approves or verifies a payment.** The moment Razorpay
captures the fee, the server verifies it — through `verifyRazorpayPayment`
(called automatically by the app after Checkout), `checkRazorpayPaymentLink`
(polled while the QR code is on screen), the signed `razorpayWebhook` or the
periodic `reconcileRazorpayPaymentLinks` sweep — and joins the student to the
room by itself. Every path runs the same idempotent transaction, so whichever
arrives first activates the booking and the others are harmless no-ops. The
commission invoice is written as **paid** in the same transaction; there is no
pending-invoice / admin-verification step.

The platform-fee sheet offers two ways to pay, both priced by the server:

* **Scan QR (default)** — the server creates (or reuses) a Razorpay Payment
  Link for the fee; the app renders its short link as a QR code with buttons to
  open the payment page or copy the link, and polls the link status every few
  seconds. An expired link can be regenerated with one tap.
* **Razorpay Checkout** — the existing in-app / browser checkout with the
  signed server verification.

`adminReviewed` is the internal name of the **joined-room** state. A pending
or failed Razorpay checkout is not a tenancy: it does not create an invoice,
change occupancy or make the room appear in the student's joined rooms. The
server verifies Razorpay's checkout signature or the signed webhook, checks
that the captured payment matches the order, amount and currency, and performs
the activation atomically. A captured payment for a booking that can no longer
be activated (another student paid first, the request was cancelled or
declined, the room is gone) is refunded automatically. A fee-waived booking
(0 % fee) is confirmed immediately without a checkout.

* Razorpay Payment Links (QR code) and Razorpay Checkout work on **Android,
  iOS and web** (`qr_flutter` renders the link as a QR, `razorpay_flutter` is
  the mobile checkout, `window.DormDostRazorpay` is the web checkout). The
  owner does **not** upload a UPI id.
* `settings/platform.feePayer` decides **who** pays the platform fee:
  `owner` (default) or `student`. Switch it in **Admin → Settings**.
* The fee becomes payable only after the student has confirmed the owner's
  acceptance. The configured payer starts the checkout from their own app;
  retries reuse the pending or failed order.
* `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET` live
  in `functions/.env` or Secret Manager; `PLATFORM_FEE_PERCENTAGE` is the
  fallback fee when `settings/platform` has no value. Without Razorpay keys
  the server refuses checkout instead of falling back to manual UPI, and
  bookings are confirmed automatically when Razorpay reports the fee paid
  (the Admin → Payments screen only corrects outstanding or legacy invoices).

### Server-owned booking state

The booking lifecycle is not a client-side transaction. Firestore rules and
Cloud Functions protect the fields that establish money, occupancy and
membership:

* clients cannot create or activate join requests, payments, Razorpay orders, refund records or invoices;
* `rooms.currentOccupancy` is changed only by server-side booking activation
  and rollback;
* a new listing is created as a **draft** (`status: draft`). It is invisible
  to the student search and it cannot be booked while its photos or its
  private exact location are missing. The server publishes it through
  `publishRoomListing`, which verifies the live owner, the listing ownership,
  the private exact location and that every staged photo was committed;
* owners change listing availability through
  `setRoomListingAvailability`, which verifies the live owner role and the
  listing ownership (and never publishes a draft);
* admins change the status of any listing through
  `adminSetRoomListingStatus` (live admin role);
* a listing is removed through `deleteRoomListing` — the server refuses a
  room with an active booking or a settled platform-fee payment (pending or
  failed checkouts do not block deletion), cancels the open requests and keeps
  their history; a captured payment that arrives later is refunded;
* notifications are created by the backend, while a client may only mark its
  own notification as read; deleting one goes through `deleteNotification`;
* administrative access is checked against the **live** Firestore profile,
  not only a custom claim that may still be present in an old ID token.

New registrations carry a server-owned `registrationCompleted` marker. Before
a rules/functions rollout, legacy profiles are backfilled with:

```bash
node tools/backfill_registration.mjs          # dry run
node tools/backfill_registration.mjs --apply  # write the marker
```

For this project the backfill has already been applied — all five production
profiles are active and registration-complete, and a fresh dry run reports no
legacy candidates.

---

## Repository layout

| Path | What is in it |
|------|---------------|
| `lib/core/` | router, theme, shared widgets, constants |
| `lib/features/` | one folder per feature (auth, students, owners, admin, payments, messaging, …) |
| `lib/firebase/` | the Firebase plumbing — Auth, Firestore, Functions, messaging |
| `lib/models/` | the hand-written data models (no build_runner) |
| `functions/src/` | the Cloud Functions |
| `tools/` | maintenance scripts (admin promotion, rules tests, end-to-end checks) |
| `firestore.rules`, `storage.rules` | the deployed security rules |
| `storage.cors.json` | the bucket CORS policy used by the published web client |

---

## Testing

```bash
flutter analyze lib test      # expect: No issues found!
flutter test                  # Dart/widget regression suite
flutter test --platform chrome test/web_firebase_config_test.dart # browser Firebase selection
npm run test:functions        # backend unit/security and room checks
npm run test:callables        # backend callable state-machine suite
tools/test_firestore_rules.sh # Firestore rules, against the emulator
tools/test_storage_rules.sh   # Storage rules, against both emulators
tools/test_private_location_cli.sh # private-location operator CLI regression
node tools/production_rules_check.mjs # deployed Firestore rules (mutates disposable test data)
node tools/production_core_flow_smoke.mjs # isolated production core flow (mutates disposable test data)
```

`npm test` runs the backend callable/unit suites, Firestore and Storage rules,
index validation, the private-location CLI regressions, and the domain
cutover checks. The functions are compiled automatically before the Node
checks read their helpers. The same analysis, tests and release builds run in
`.github/workflows/ci.yml` for pushes and pull requests.

The two `node tools/production_*` commands above intentionally exercise the
live project and create disposable data. After callable App Check enforcement
is enabled, set `DORMDOST_APP_CHECK_TOKEN` and
`DORMDOST_REQUIRE_APP_CHECK=1` so the scripts fail before creating data
when the token is missing.

---

## Deployment

See [`DEPLOYMENT.md`](DEPLOYMENT.md) for the full guide: environment
variables, the OTP providers, the deployment commands and the troubleshooting
notes.

Use this rollout order so existing accounts are not locked out by the stricter
registration checks. If Firebase CLI is installed only by the root `npm ci`,
replace `firebase` with `npx firebase` in the commands below:

```bash
firebase login
firebase use myfirstapp-fa30f52b

node tools/backfill_registration.mjs --apply   # legacy profiles get the marker
firebase deploy --only functions
firebase deploy --only firestore:rules,firestore:indexes
firebase deploy --only storage

# Bucket CORS is separate from Storage rules; required for web room photos.
npm run storage:cors:check
npm run storage:cors:apply

flutter build apk --release --split-per-abi
```

### Release signing and Android OAuth

A distributable Android release must use a protected upload/release key. Set
these four values in the build environment (or as matching Gradle
properties); do not commit the keystore or its passwords:

```text
DORMDOST_RELEASE_STORE_FILE
DORMDOST_RELEASE_STORE_PASSWORD
DORMDOST_RELEASE_KEY_ALIAS
DORMDOST_RELEASE_KEY_PASSWORD
```

The upload key of this project lives outside the repository:

```text
~/.config/dormdost/dormdost-upload.jks     (PKCS#12)
~/.config/dormdost/release-signing.env      (the four values above)
```

Its fingerprints are registered with the Firebase Android app
(`1:96035616668:android:ddc59d559d0bc64b88fa59`):

```text
SHA-1   0B:8F:32:33:C7:49:49:EB:F4:D4:70:DB:99:8C:A5:28:B3:7A:EE:41
SHA-256 66:09:19:FA:38:4F:C4:FD:54:5A:D7:27:CD:04:6D:9E:9F:5D:BA:D6:02:45:1E:34:9A:D5:5D:C9:06:94:74:8B
```

A PKCS#12 store has one password for the store and its key, so
`DORMDOST_RELEASE_KEY_PASSWORD` is the same value as
`DORMDOST_RELEASE_STORE_PASSWORD`. The full procedure — the build, the
signature check, the bundletool size check and the CI secrets — is in
[`DEPLOYMENT.md`](DEPLOYMENT.md).

When all four values are absent, the build falls back to the debug key so
local and CI size validation can still run. A partial configuration (including
a missing or blank value) fails the Gradle build instead of silently producing
a debug-signed release. A debug-key artifact is **not** production-signed and
must not be published as an app update.

Every certificate which will run the app must also be registered in the
Firebase Android OAuth client: the local/debug SHA-1, the CI/upload SHA-1,
and the Play App Signing SHA-1. A CI runner or Play build with an
unregistered certificate cannot complete Google sign-in.

The upload key must be backed up in a private place and enrolled in **Play
App Signing**; Play then issues its own app-signing key and the upload key is
used only for the upload artifact. Losing the upload key means the app can
no longer be updated through Play.

The exact room address is stored in the server-owned
`roomPrivate/{roomId}` collection. Public `rooms/{roomId}` documents retain
only city/state and the rounded `geoCell`; an accepted student receives the
exact address through `getRoomVisitDetails`. The staged production rollout
for this project is complete and the durable finalization latch prevents the
legacy exact-public-write window from reopening. The full procedure and
recovery rules remain in
[`docs/PRIVATE_LOCATION_MIGRATION.md`](docs/PRIVATE_LOCATION_MIGRATION.md).

### Room-photo access policy

Room photos are **public media by design**: a listing photo is meant to be
seen by every prospective tenant, so its download URL is a bearer URL. The
policy which makes that acceptable is narrow and explicit:

* the **exact address stays private**. A photo never contains the address as
  a machine-readable field; the location lives in the server-owned
  `roomPrivate/{roomId}` document and is handed out only to an accepted
  student through `getRoomVisitDetails`;
* the download URL carries a **per-object, high-entropy token** which the
  server mints when it stages the photo. The token is not derived from the
  room id, the owner id or the file name, so the URL cannot be guessed or
  enumerated from the listing;
* the URL is **revoked by deletion**: the durable room-photo cleanup removes
  the Storage object when a photo is no longer referenced, which invalidates
  the token with it;
* **clients cannot write** to the bucket. Every object is written by the
  Admin SDK inside `stageRoomPhoto` / `commitRoomPhotoChanges`, which
  validate the live owner, the listing generation, the image bytes, the
  quota and the exact `rooms/{ownerId}/{roomId}/…` path.

In short: a room photo is public content with an unguessable URL, while the
address of the room is not. The detailed protocol is described in
[`DEPLOYMENT.md`](DEPLOYMENT.md#57-room-photo-access-policy).

### Profile-picture policy

The picture of a profile is **server-owned**, like the contact facts:

* the user picks a photo in the app and **crops** it. The cropper reads
  JPEG, PNG, GIF, BMP and WebP; a modern format such as HEIF is converted by
  the platform first. The result is scaled to at most 1024 pixels and encoded
  as a JPEG, because a PNG is far too large for a profile picture;
* the client sends the cropped bytes to `uploadProfilePicture`. The server
  validates the live account and the bytes, writes the object with the Admin
  SDK into `profile-images/{uid}/…` and publishes the download URL itself. A
  client can neither create an object in the namespace nor point its own
  profile at an address of the internet — the Firestore rules do not even
  allow a client to write the `profileImage` field;
* a **Google account brings its own picture**. The server copies it into the
  same namespace when the account is created and when the profile is
  synchronised. Only `*.googleusercontent.com` addresses are downloaded, the
  download is bounded (two megabytes, ten seconds) and a picture which Google
  serves as HEIF is asked for again with a size directive, so that Google
  itself delivers a JPEG;
* a picture which the user chose by hand is never replaced, and a picture
  which the user removed stays removed — the removal is remembered on the
  profile (`profileImageSource: 'removed'`);
* the picture of a deleted account is removed with the account.

> **Rotate the mailbox token.** A live bearer token for the OTP mailbox was
> committed to the repository in `.mail_inbox.json`. The file has been deleted
> and is now git-ignored, but the token itself is still valid in the mail
> provider — revoke/rotate it there before the next deployment.
