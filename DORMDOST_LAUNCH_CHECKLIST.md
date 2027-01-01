# DORMDOST — PRE-LAUNCH PRODUCTION CHECKLIST

**Audit Date:** January 1, 2027  
**Application Version:** `1.0.14+15`  
**Firebase Project:** `myfirstapp-fa30f52b`  
**Website:** `https://dormdost.com`

Allowed Status Categories:
- `PASS`
- `FAIL`
- `NEEDS MANUAL VERIFICATION`
- `NOT IMPLEMENTED`
- `NOT APPLICABLE`

---

## A. Flutter & Application Architecture

| Check | Status | Notes |
|---|---|---|
| Static analysis (`flutter analyze`) passes with zero warnings or errors | `PASS` | Verified post-fix (`No issues found!`) |
| Full automated unit, widget, layout, and button-audit test suite (`flutter test`) | `PASS` | **781 / 781** tests passed |
| FlutterFire plugin release-train compatibility (`flutterfire_release_train_test.dart`) | `PASS` | Matching Pigeon/platform-interface train verified |
| Router role isolation (`student`, `owner`, `admin`) and auth redirect state machine | `PASS` | Pure `resolveAuthRedirect` verified against privileges and incomplete profiles |
| Session escape actions on `/role-selection` and `/verify-phone?mode=link` (`P1-02`) | `PASS` | Fixed in code (`"Use a different account"` added and widget-tested) |
| Email validation supports `+` subaddressing and academic/modern TLDs (`P2-01`) | `PASS` | Fixed in `AppValidators.validateEmail` and tested in `test/validators_test.dart` |
| OS accessibility text scaling respected within safe layout bounds (`P2-02`) | `PASS` | Clamped to `0.85x–1.35x` in `lib/main.dart` instead of forced `1.0x` |
| Dark mode rendering on `SplashScreen` and core screens (`P2-04`) | `PASS` | Fixed `SplashScreen` `theme.scaffoldBackgroundColor` |
| Cached network images and graceful error fallbacks across user/admin cards (`P2-07`) | `PASS` | Upgraded `StudentProfileScreen` to `AppAvatar` and `_AdminRoomCard` to `AppImage` |
| Client release logs free of raw GPS latitude/longitude coordinates (`P2-03`) | `PASS` | Redacted raw coordinates from `SplashScreen` `AppLogger.info` |

---

## B. Authentication & Account Security

| Check | Status | Notes |
|---|---|---|
| Zero fictional test phone numbers active in **live** Firebase Auth (`P0-01`) | `FAIL` | 5 test numbers (`+16505550100`..`0104`) currently active in live `myfirstapp-fa30f52b`; tooling fixed—run `node tools/firebase_identity_config.mjs --apply` |
| Anonymous Authentication disabled in **live** Firebase Auth (`P0-02`) | `FAIL` | `signIn.anonymous.enabled` is currently `true` in live Firebase Auth; run `node tools/firebase_identity_config.mjs --apply` |
| Firebase Auth reCAPTCHA & SMS Bot / Toll-Fraud Protection enabled in **live** project (`P0-02`) | `FAIL` | Live Identity Toolkit `recaptchaConfig` is currently `OFF` across 10 enabled SMS countries; enable in Firebase Console |
| Google Sign-In provider enabled and `dormdost.com` authorized in live Firebase Auth | `PASS` | Read-only check confirmed `google.com: enabled=true` and `dormdost.com` in `authorizedDomains` |
| Server-verified phone proof (`dormDostVerifiedPhone`) enforced on live Peer Auth records | `PASS` | Verified by `live_phone_participants_test.mjs` (60/60) and `verified_phone_claim_unit_test.mjs` (4/4) |
| Self-service in-app Account Deletion UI & safe tenancy preflight (`P0-03`) | `PASS` | Implemented via `deleteMyAccount` callable (`scanAccountDeletionBlockers`) + Profile UI; requires `firebase deploy --only functions` + client release |
| Password reset & signed-in `"Change Password"` parity for Student and Owner profiles (`P2-07`, `P3-02`) | `PASS` | Implemented with phone-only account guard and `"Back to Profile"` navigation |
| Logout generation safety against stale Firestore profile stream events | `PASS` | Verified by `test/auth_session_relogin_test.dart` |

---

## C. Firebase, Cloud Functions & Security Rules

| Check | Status | Notes |
|---|---|---|
| Cloud Functions TypeScript build (`npm --prefix functions run build`) | `PASS` | `tsc` exited `0` |
| Firestore Security Rules default-deny, RBAC, and field-immutability audit | `PASS` | **334 / 334** emulator rule checks passed (`npm run test:rules`) |
| Firebase Storage Security Rules & server magic-byte image validation | `PASS` | **51 / 51** Storage rule checks + `room_media_test.mjs` + `profile_media_test.mjs` passed |
| Firestore composite & collection-group indexes (`firestore.indexes.json`) | `PASS` | Verified by `tools/firestore_indexes_test.mjs` (2/2) and full callable suite |
| Firebase App Check enforced (`APP_CHECK_ENFORCE=true`) on Cloud Functions, Firestore & Storage (`P0-02`) | `FAIL` | Currently `APP_CHECK_ENFORCE=false`; enable after adding iOS App Attest entitlement (`P1-05`) and verifying Play Integrity SHA-256 |
| Server-side enforcement of Maintenance Mode and Launch-Pincode geofence (`P1-04`) | `NOT IMPLEMENTED` | Currently enforced only in client `SplashScreen`; mutating callables and direct web hash URLs bypass it |
| Updated Cloud Functions (`deleteMyAccount`, iOS APNs sound, dead FCM cleanup) deployed to live project | `NEEDS MANUAL VERIFICATION` | Local code verified (1,600/1,600 callable checks); operator must run `firebase deploy --only functions` |
| Firestore Point-in-Time Recovery (PITR) and scheduled daily GCS backups enabled | `NEEDS MANUAL VERIFICATION` | Not codified in repository; verify/enable in Google Cloud / Firebase Console before accepting live payments |

---

## D. Security & Secret Hygiene

| Check | Status | Notes |
|---|---|---|
| Zero hardcoded private API keys, Razorpay secrets, or Brevo credentials in client source/bundles | `PASS` | Audited across `lib/`, `web/`, `android/`, `ios/`, and `tools/` |
| Historical `.mail_inbox.json` bearer token revoked/rotated at mail provider (`P1-06`) | `NEEDS MANUAL VERIFICATION` | Documented in `DEPLOYMENT.md:1487`; confirm revocation at mail provider |
| Exact room street addresses & GPS isolated in server-only `roomPrivate` (`ROOM_LOCATION_STAGE=private`) | `PASS` | Verified in `functions/.env`, `firestore.rules`, and `test_private_location_cli.sh` |
| Admin UIDs masked in support conversations (`adminSupportIdentityFor`) | `PASS` | Verified in `backend_callable_test.mjs` and `security_hardening_test.mjs` |
| Server-side PII masking in logs (`maskPii.ts`) | `PASS` | Verified by `tools/mask_pii_test.mjs` (18/18) |
| Storage CORS restricted strictly to `https://dormdost.com` and project Hosting origins | `PASS` | Verified in `storage.cors.json` and read-only `configure_storage_cors.mjs` |
| WebView JavaScriptbridge / insecure cleartext HTTP disabled | `NOT APPLICABLE` | App does not embed arbitrary `WebView` widgets; external URLs use `url_launcher` and Razorpay SDK |

---

## E. Email & Brevo OTP Infrastructure

| Check | Status | Notes |
|---|---|---|
| Cryptographic 6-digit OTP generation, salted SHA-256 hashing, 10-min expiry & 5-attempt lockout | `PASS` | Verified in `functions/src/otp.ts` and `otp_atomicity_test.mjs` |
| Resend cooldown (30s) and per-recipient hourly rate limit (5/hour) | `PASS` | Transactional enforcement verified (note `P2-08`: quota increments prior to Brevo HTTP call) |
| Brevo delivery failures reported explicitly (`delivered: false`) without silent success | `PASS` | Verified in `functions/src/otp.ts` |
| Live DNS DKIM (`brevo1._domainkey`, `brevo2._domainkey`, `firebase1._domainkey`, `firebase2._domainkey`) active | `PASS` | Verified via live DNS lookup on `dormdost.com` |
| Live DNS SPF record includes Brevo (`include:spf.sendinblue.com`) (`P3-04`) | `NEEDS MANUAL VERIFICATION` | Live SPF currently includes Cloudflare & Firebase Mail only; add `include:spf.sendinblue.com` if Brevo uses `dormdost.com` envelope sender |

---

## F. Payment Gateway Readiness (Razorpay)

| Check | Status | Notes |
|---|---|---|
| Server-computed INR paise order creation & live participant/room validation | `PASS` | Verified in `functions/src/payments.ts` and emulator tests |
| `verifyRazorpayPayment` verifies HMAC-SHA256 signature AND Razorpay API `captured` status/amount | `PASS` | Constant-time `timingSafeEqual` + server-to-server `fetchRazorpayPayment` check |
| `razorpayWebhook` verifies `x-razorpay-signature` against `rawBody` & handles replays idempotently | `PASS` | Verified against mock Razorpay webhook test suite |
| Automatic refund queueing & 10-minute retry worker for late, duplicate, blocked, or room-full captures | `PASS` | Verified in `retryPendingRazorpayRefunds` integration tests |
| Live Razorpay Dashboard webhook URL & subscribed events configured for `rzp_live_*` | `NEEDS MANUAL VERIFICATION` | Verify `razorpayWebhook` URL, active toggle, and matching secret in Razorpay Live Dashboard |
| Published `/pricing/` fee percentage (`30%`) aligned with live `settings/platform` (`15%`) (`P2-08`) | `NEEDS MANUAL VERIFICATION` | Confirm intended launch commission rate and align `/pricing/` + `/sample-invoice/` with Firestore `settings/platform` |
| Controlled ₹1 / minimum live payment & refund smoke test on production post-deploy | `NEEDS MANUAL VERIFICATION` | Not executed during audit per non-mutation rule; run once before public announcement |

---

## G. Android Store Readiness

| Check | Status | Notes |
|---|---|---|
| Package ID `com.dormdost.dormdost`, release keystore signing, and `allowBackup="false"` | `PASS` | Verified in `build.gradle.kts` and `AndroidManifest.xml` |
| Release App Bundle (`flutter build appbundle --release`) builds cleanly | `PASS` | Built `DormDost-1.0.13.aab` (71.5 MB) |
| Split-ABI Release APKs (`flutter build apk --release --split-per-abi`) & native `.so` verification | `PASS` | Verified `armeabi-v7a`, `arm64-v8a`, `x86_64` via `check_release_apk_contents.dart` |
| Android Lint (`./android/gradlew -p android :app:lintDebug`) passes with 0 errors | `PASS` | `BUILD SUCCESSFUL` |
| Google Play App Signing SHA-256 & SHA-1 registered in Firebase Project Settings & App Check | `NEEDS MANUAL VERIFICATION` | Verify Play Console "App signing key certificate" fingerprints in Firebase Console |
| Android App Links (`autoVerify` + `/.well-known/assetlinks.json`) | `NOT IMPLEMENTED` | Optional; notifications route via FCM payload `type` rather than HTTPS App Links |

---

## H. iOS App Store Readiness

| Check | Status | Notes |
|---|---|---|
| Bundle ID `com.dormdost.dormdost`, `ITSAppUsesNonExemptEncryption = false`, iOS 15.0+ target | `PASS` | Verified by `test/ios_release_readiness_test.dart` |
| Unused `NSLocationAlwaysAndWhenInUseUsageDescription` removed from `Info.plist` (`P1-03`) | `PASS` | Removed and guarded by regression test |
| All App Store & device icons have exact slot dimensions and zero alpha channel | `PASS` | Verified by `test/ios_release_readiness_test.dart` |
| iOS Release device build (`flutter build ios --release --no-codesign`) succeeds | `PASS` | Built `build/ios/iphoneos/Runner.app` (59.8 MB) |
| iOS APNs push payload includes `aps.sound = 'default'` (`P2-06`) | `PASS` | Fixed in `functions/src/notifications.ts` (deploy required) |
| iOS App Attest entitlement (`com.apple.developer.devicecheck.appattest-environment`) (`P1-05`) | `FAIL` | Missing from `ios/Runner/Runner.entitlements`; add `production` entitlement before enforcing App Check |
| Signed Xcode Archive (`.ipa`), APNs `.p8` key in Firebase, and physical iPhone TestFlight smoke test | `NEEDS MANUAL VERIFICATION` | Requires Apple Developer Distribution signing & TestFlight device run |

---

## I. Website & Firebase Hosting Readiness (`https://dormdost.com`)

| Check | Status | Notes |
|---|---|---|
| Live `https://dormdost.com` & `www` redirect (`301`), TLS certificate, and HSTS / security headers | `PASS` | Verified via live HTTPS inspection and `domain_cutover.mjs status` |
| All 8 public marketing & legal pages accessible without authentication and valid HTML (`html-validate`) | `PASS` | `0` HTML errors; all 8 public routes return HTTP `200` |
| Canonical tags, Open Graph, JSON-LD, `favicon.ico`, `robots.txt`, and `sitemap.xml` (`verify_web_seo.mjs`) | `PASS` | Verified on release `build/web` output |
| `/home/` registration CTAs (`href="/register"`) route cleanly to `/register` after startup gate (`P1-01`) | `PASS` | Fixed in `web/index.html`, `app_router.dart`, and `splash_screen.dart` |
| Updated `build/web` deployed to live Firebase Hosting (`https://dormdost.com`) | `NEEDS MANUAL VERIFICATION` | Built and verified locally; run `firebase deploy --only hosting` to publish live |
