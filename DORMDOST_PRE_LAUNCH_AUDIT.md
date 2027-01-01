# DORMDOST — COMPLETE PRE-LAUNCH PRODUCTION AUDIT

**Audit Date:** January 1, 2027  
**Application:** DormDost (`v1.0.14+15`, audited from `v1.0.13+14`)  
**Production Domain:** `https://dormdost.com`  
**Firebase Project:** `myfirstapp-fa30f52b`  
**Technology Stack:** Flutter 3.41+ / Dart 3.11+ (Android, iOS, Web) · Cloud Functions for Firebase (Node 22 / TypeScript, `v1` + `v2` triggers) · Cloud Firestore · Firebase Storage · Firebase Authentication · Firebase Hosting · Firebase Remote Config · Firebase App Check · Brevo Transactional Email API · Razorpay Orders, UPI QR / Payment Links, Refunds & Webhooks

---

## 1. Executive Summary

DormDost demonstrates unusually mature engineering across its transactional core: server-owned booking transitions, HMAC-verified Razorpay checkout and webhook settlement, automatic late/conflict payment refunds, split public/private room coordinates (`rooms` vs `roomPrivate`), server-verified phone claim gating (`dormDostVerifiedPhone`), strict default-deny Firestore and Storage security rules (385 rule assertions passing), and an extensive automated test suite (781 Flutter tests + 1,690+ backend emulator assertions).

However, **DormDost is NOT ready for public launch today (`NO-GO` until live infrastructure blockers and fresh deployments are completed)**.

While auditing both the full repository and the **live read-only production Firebase/DNS/Hosting posture** of `myfirstapp-fa30f52b` and `https://dormdost.com`, we uncovered **3 Critical (P0)** issues, **6 High (P1)** issues, **8 Medium (P2)** issues, and **4 Low (P3)** issues:

- **Live P0 Authentication Bypass & SMS/Auth Abuse Exposure (`P0-01`, `P0-02`):** Read-only inspection of live Firebase Identity Toolkit settings revealed **five fictional test phone numbers (`+16505550100`–`+16505550104`) enabled in production** with a static 6-digit OTP previously committed in repository tooling (`tools/firebase_identity_config.mjs`), alongside **Anonymous Authentication enabled (`signIn.anonymous.enabled = true`)**, **Firebase Auth reCAPTCHA / SMS bot protection turned `OFF`**, and **`APP_CHECK_ENFORCE=false`**. Together, any internet actor can currently mint verified-phone Student/Owner accounts without receiving an SMS, or script anonymous user creation and SMS toll-fraud attacks against the Blaze billing account.
- **P0 App Store / Google Play Rejection & Unsafe Client Account Deletion (`P0-03`):** Neither Student nor Owner profiles exposed an in-app **"Delete Account"** flow (mandatory under Apple App Store Guideline 5.1.1(v) and Google Play's Account Deletion policy, and promised in DormDost's Privacy Policy). Worse, the unreferenced `AuthRepository.deleteAccount()` method called `FirebaseAuth.currentUser.delete()` directly on the client, bypassing `assertAccountDeletionIsSafe` and destroying Auth credentials before checking active tenancies or unsettled payments. **We remediated this end-to-end in code** via a new `deleteMyAccount` Cloud Function callable with a read-only `scanAccountDeletionBlockers` preflight and in-app UI across `StudentProfileScreen`, `OwnerProfileScreen`, and `EditProfileScreen`.
- **High-Severity Web CTA Broken Flow, Auth Session Trap & iOS Rejection Risk (`P1-01`, `P1-02`, `P1-03`):** Every `"Create account"` / `"Get started"` / `"Register as an owner"` button on `https://dormdost.com/home/` (`href="/register"`) failed to open registration, stranding users on Login at `/register#/login`. Partially registered users on `/role-selection` and `/verify-phone?mode=link` had no Sign-Out button to escape their session. `ios/Runner/Info.plist` declared `NSLocationAlwaysAndWhenInUseUsageDescription` without background location usage (an automatic App Store 5.1.1 rejection), and local `flutter build ios` failed due to a stale `StayServe` Xcode `.xcconfig` override. **All three were fixed and verified in code.**
- **Remaining Architectural & Operational Blockers (`P1-04`, `P1-05`, `P1-06`):** Client-only enforcement of maintenance mode and launch-pincode geofencing (`SplashScreen` only), missing iOS App Attest entitlement (`com.apple.developer.devicecheck.appattest-environment`) blocking `APP_CHECK_ENFORCE=true`, commercial platform-fee mismatch (`30%` on `/pricing/` vs `15%` live admin runbook), and manual confirmation of rotation for a historically committed `.mail_inbox.json` token.

All safe codebase fixes across **P0, P1, P2, and P3** (18 modified/added code & test units across 36 files) have been implemented and verified with **zero regressions** across `flutter analyze`, **781/781 Flutter tests**, **1,690+ Cloud Functions emulator checks**, HTML/SEO validation, and Web/Android/iOS release builds.

---

## 2. Architecture Overview

### 2.1 Frontend Architecture (`lib/`, `packages/`, `web/`)
- **Framework & State Management:** Flutter 3.41+ using `flutter_riverpod` (`ProviderScope`, `StateNotifier`, `StreamProvider`, `FutureProvider`) and `go_router` (`HashUrlStrategy` on Web, nested `ShellRoute` navigation for Student, Owner, and Admin workspaces).
- **Local UI Packages:** Custom workspace packages `packages/material_ui` and `packages/cupertino_ui` wrap Material 3 primitives and platform typography/controls.
- **Core Modules (`lib/core/`):** Centralized `AppRouter` (`resolveAuthRedirect` pure state-machine guard), `AppValidators`, `AppLogger`, `AppConstants`, responsive breakpoints, and shared `AppImage` / `AppAvatar` / `ConfirmationDialog` widgets.
- **Feature Modules (`lib/features/`):**
  - `auth`: Email/password login, Brevo 6-digit email OTP verification, Firebase Phone Auth (SMS OTP + mandatory phone linking), Google Sign-In, role selection (`student` / `owner`), password reset, and startup gate (`SplashScreen` handling force-update, maintenance mode, and launch-pincode geofencing).
  - `students`: Room discovery, filtering, distance sorting, room detail & reviews, join request lifecycle, saved rooms, joined rooms, visit coordinate access, and student profile.
  - `owners`: Draft-staged room creation & atomic listing edits, photo upload (`flutter_image_compress` + Firebase Storage), occupancy release, incoming request approval/decline, commission invoices, and owner profile.
  - `payments`: `PlatformFeeSheet` supporting native/web Razorpay Checkout (`createRazorpayOrder` + `verifyRazorpayPayment`) and Desktop/Mobile UPI QR / Payment Link polling (`createRazorpayPaymentLink` + `checkRazorpayPaymentLink`).
  - `messaging` & `support`: Request-bound student–owner chat, directional user blocking (`users/{uid}/blockedUsers/{peerId}`), and opaque admin support channels (`startSupportConversation`).
  - `admin`: Overview analytics, user moderation (role changes, ban/unban, token revocation, scheduled/immediate account deletion), listing status moderation, booking request review/cancellation, commission & fee-payer settings, private location migration controls, and support inbox.
- **Public Marketing & Legal Site (`web/`):** Static SEO-indexed HTML pages under `/home/`, `/about/`, `/pricing/`, `/refund-policy/`, `/sample-invoice/`, `/terms/`, `/privacy-policy/`, and `/contact/`, co-hosted with the Flutter SPA shell (`web/index.html`) on Firebase Hosting.

### 2.2 Backend & Security Architecture (`functions/src/`, `firestore.rules`, `storage.rules`)
- **Callable Envelope & App Check Wrapper (`functions/src/appCheck.ts`):** Every HTTPS callable is wrapped by `callableHttps`, enforcing optional App Check verification (`APP_CHECK_ENFORCE`), stripping client `__dormdostCallableMeta` envelopes, and enforcing server-side minimum client version checks (`MIN_APP_VERSION`).
- **Identity & Role Claims (`otp.ts`, `authProfile.ts`, `roleClaims.ts`, `profileBootstrap.ts`):**
  - `onUserCreate` bootstraps `users/{uid}` with `role: 'student'`, `roleClaimed: false`, `registrationCompleted: false`, `isActive: false`.
  - Custom claim `dormDostVerifiedPhone` is minted only after server-verified phone proof (`phoneVerificationProofs`) and checked live against `auth.getUser(uid)` on sensitive booking, messaging, review, and payment transitions.
  - Durable outbox workers (`roleClaimPublicationJobs`, `registrationRollbackOperations`) repair partial registration or claim-publication failures on schedule.
- **Listings & Location Privacy (`rooms.ts`, `roomEditing.ts`, `privateLocations.ts`, `visits.ts`):**
  - Public `rooms/{roomId}` documents hold jittered/area-level coordinates (`ROOM_LOCATION_STAGE=private`), while exact street addresses and GPS coordinates live in server-only `roomPrivate/{roomId}`, disclosed via `getRoomVisitDetails` only to the owner, admins, or students with an accepted/joined booking.
- **Bookings & Payments (`requests.ts`, `payments.ts`, `razorpay.ts`):**
  - Server-transactional state machine: `pending` → `ownerConfirmed` (or legacy `studentConfirmed`) → Razorpay payment settlement → `adminReviewed` (joined) + `commissionInvoices/{invoiceId}` (`paid`) + `rooms/{roomId}.currentOccupancy` increment.
  - Dual settlement paths (client `verifyRazorpayPayment` callable + HMAC-authenticated `razorpayWebhook` HTTP endpoint) converge on a single idempotent Firestore transaction (`settleVerifiedRazorpayPayment`). Late or conflicting captures (cancelled request, full room, blocked pair, mismatched amount) automatically enqueue durable refunds in `paymentRefunds/{paymentId}` retried every 10 minutes by `retryPendingRazorpayRefunds`.

---

## 3. Complete Audit Coverage

| Audit Domain | Scope Inspected | Verification Method |
|---|---|---|
| **A. Flutter & App Architecture** | All Dart files under `lib/` (118 files), `packages/material_ui`, `packages/cupertino_ui`, `pubspec.yaml`, `analysis_options.yaml` | Static code review, `flutter analyze`, `flutter pub outdated`, 781 unit/widget/layout/button-audit tests |
| **B. Auth & Account Security** | `auth_service.dart`, `auth_provider.dart`, all 7 auth screens, `app_router.dart`, `otp.ts`, `authProfile.ts`, `roleClaims.ts`, live Identity Toolkit API config | Emulator integration tests, widget tests, read-only live `firebase_identity_config.mjs` & `firebase_auth_providers.mjs` checks |
| **C. Firebase & Backend** | All 39 TypeScript modules in `functions/src/`, `firestore.rules`, `storage.rules`, `firestore.indexes.json`, `firebase.json`, `remoteconfig.json`, `storage.cors.json` | `tsc`, 334 Firestore rule tests, 51 Storage rule tests, 1,690+ emulator callable assertions, index/batch tests |
| **D. Application Security** | Secret hygiene (`functions/.env`, git working tree, `tools/`, Android/iOS/Web configs), IDOR/RBAC checks, file-upload magic-byte & path checks, PII log masking, CORS/CSP/HSTS headers | `security_hardening_test.mjs`, `mask_pii_test.mjs`, rule red-team review, live HTTP security header inspection |
| **E. Email & Brevo OTP** | `functions/src/otp.ts`, `firebase_email_domain.mjs`, live DNS TXT/SPF/DKIM/DMARC records for `dormdost.com` | `otp_atomicity_test.mjs`, live DNS `dig` checks on `dormdost.com`, `_dmarc`, `brevo1/2._domainkey`, `firebase1/2._domainkey` |
| **F. Payment Gateway (Razorpay)** | `payments.ts`, `razorpay.ts`, `requests.ts`, `razorpay_service*.dart`, `platform_fee_sheet.dart`, `payment_providers.dart` | Mock Razorpay server + emulator race/webhook/refund/QR/link tests in `backend_callable_test.mjs` |
| **G. Android & iOS Readiness** | `android/app/build.gradle.kts`, `AndroidManifest.xml`, signing/key loading, `ios/Runner/Info.plist`, `Runner.entitlements`, `project.pbxproj`, app icons, launch storyboards | `flutter build appbundle --release`, `flutter build apk --release --split-per-abi`, `:app:lintDebug`, `check_release_apk_contents.dart`, `flutter build ios --release --no-codesign` |
| **H. Website & SEO (`dormdost.com`)** | All 12 files in `web/`, `firebase.json` hosting rewrites/headers, live `https://dormdost.com` & `https://www.dormdost.com` endpoints | `html-validate`, `flutter build web --release`, `verify_web_seo.mjs`, live HTTP `curl -I` / route & domain cutover checks |
| **I. Performance & Scalability** | Startup latency, Firestore query cardinality, `AdminRepository` reads, collection-group scans, image caching, widget rebuild boundaries | Code path & query complexity analysis, release bundle size inspection |
| **J. UX & Functional QA** | Registration, login, phone link, role choice, room search, booking, Razorpay sheet, chat, support, profile, dark mode, font scaling, account deletion | `button_audit_test.dart` across Student/Owner/Admin/Auth panels, multi-viewport & `1.6x` text-scale tests |

---

## 4. Confirmed Bugs

Every item in this section was reproduced or deterministically confirmed in the live configuration, build pipeline, or source code.

### [P0-01] Fictional Test Phone Numbers Active in Live Production Firebase Auth
- **Severity:** **P0 — Critical** *(Tooling Fixed in Code; Live Firebase Auth Needs `--apply`)*
- **Affected Location:** Live Firebase Identity Toolkit config (`projects/myfirstapp-fa30f52b/config`) & [tools/firebase_identity_config.mjs](file:///Users/shauryaprataprai/Desktop/DormDost/tools/firebase_identity_config.mjs)
- **Technical Explanation:** `tools/firebase_identity_config.mjs` previously hardcoded five test phone numbers (`+16505550100` through `+16505550104`) mapped to a static 6-digit OTP code in repository source and applied them to the production Firebase project. Read-only inspection of live Firebase Auth confirmed all five test numbers are currently active in production. Because Firebase Auth issues a genuine `sign_in_provider: "phone"` ID token for configured test numbers without sending SMS or running reCAPTCHA, `completeRegistration` and `registerUserRole` treat these accounts as phone-verified (`dormDostVerifiedPhone`) and waive the Brevo email OTP challenge (`otp.ts:965–991`).
- **Steps to Reproduce:**
  1. Run `node tools/firebase_identity_config.mjs` (read-only check).
  2. Observe `current: testPhoneNumbers=5` on live project `myfirstapp-fa30f52b`.
  3. On `https://dormdost.com/#/phone-auth`, entering any of those five numbers with the static code signs straight into production Firebase Auth without SMS delivery.
- **Actual Impact on Users:** Complete bypass of phone and email identity verification for up to 5 concurrent attacker accounts (repeatable infinitely once combined with self-service account deletion), enabling fake room listings, spam booking requests, and chat abuse.
- **Recommended Fix:** Keep `testPhoneNumbers: {}` empty in production by default in `tools/firebase_identity_config.mjs` (implemented) and apply the cleaned configuration to live Firebase Auth (`node tools/firebase_identity_config.mjs --apply`).
- **Verification Method:** Run `node tools/firebase_identity_config.mjs` after `--apply` and confirm `testPhoneNumbers=0` and exit code `0`.

---

### [P0-03] Missing Self-Service In-App Account Deletion & Unsafe Client `user.delete()`
- **Severity:** **P0 — Critical** *(FIXED IN CODE — Needs Functions & Client Deploy)*
- **Affected Location:** [lib/firebase/auth/auth_service.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/firebase/auth/auth_service.dart#L789-L809), [functions/src/admin.ts](file:///Users/shauryaprataprai/Desktop/DormDost/functions/src/admin.ts#L170-L240), [lib/features/students/presentation/screens/student_profile_screen.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/students/presentation/screens/student_profile_screen.dart), [lib/features/owners/presentation/screens/owner_profile_screen.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/owners/presentation/screens/owner_profile_screen.dart), [lib/features/profile/presentation/screens/edit_profile_screen.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/profile/presentation/screens/edit_profile_screen.dart)
- **Technical Explanation:**
  1. DormDost creates user accounts in-app, so Apple App Store Review Guideline 5.1.1(v) and Google Play's User Data Account Deletion policy require an easily discoverable in-app account deletion flow. DormDost's own Privacy Policy also states users can delete their account, yet no UI screen called `deleteAccount()`.
  2. `AuthRepository.deleteAccount()` called `await user.delete()` directly on the client SDK. Had it been wired to UI, Firebase Auth would have deleted the user's login credentials **before** `onUserDelete` triggered `enqueueAccountDeletion` → `assertAccountDeletionIsSafe(uid)`. For any student with an active joined booking or owner with an occupied room, `assertAccountDeletionIsSafe` blocks data erasure—leaving the user permanently locked out with deleted credentials while their profile remained stranded in Firestore.
  3. During emulator testing of our new `deleteMyAccount` callable, we also caught and fixed a subtle fence bug: `assertAccountDeletionIsSafe` itself mutated `users/{uid}` to `isActive: false, deletionState: 'deleting'` before scanning bookings. Calling it directly on a rejected self-deletion deactivated the user's profile without a deletion job. Extracting a read-only `scanAccountDeletionBlockers(uid)` preflight resolved this cleanly.
- **Actual Impact on Users:** Guaranteed iOS App Store rejection, Google Play policy non-compliance, privacy policy discrepancy, and permanent account lockout if client-side `user.delete()` had been invoked during an active tenancy.
- **Recommended Fix:** Expose `deleteMyAccount` callable in `functions/src/admin.ts` (running `scanAccountDeletionBlockers` before `enqueueAccountDeletion` + `processAccountDeletionJob`), route `AuthRepository.deleteAccount()` through `deleteMyAccount`, and add confirmation-gated `"Delete Account"` controls to Student Profile, Owner Profile, and Edit Profile (implemented).
- **Verification Method:** Verified via `testSelfServiceAccountDeletion` in `functions/test/backend_callable_test.mjs` (unauthenticated rejected, admin self-delete rejected, student with active `adminReviewed` booking rejected with `isActive: true` preserved, safe student deleted from both Auth and Firestore) and `test/account_deletion_sync_test.dart`.

---

### [P1-01] Marketing Homepage Registration CTAs (`/register`) Broken on Web
- **Severity:** **P1 — High** *(FIXED IN CODE — Needs Web Deploy)*
- **Affected Location:** [web/home/index.html](file:///Users/shauryaprataprai/Desktop/DormDost/web/home/index.html#L446-L651), [web/index.html](file:///Users/shauryaprataprai/Desktop/DormDost/web/index.html#L168-L195), [lib/core/routing/app_router.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/core/routing/app_router.dart#L251-L258), [lib/features/auth/presentation/screens/splash_screen.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/auth/presentation/screens/splash_screen.dart#L31-L50)
- **Technical Explanation:** `web/home/index.html` links `"Create account"`, `"Get started"`, and `"Register as an owner"` to `href="/register"`, which Firebase Hosting rewrites to `web/index.html`. However, the Flutter web app runs with `HashUrlStrategy` (default `GoRouter` hash routing, `initialLocation: '/splash'`), and `SplashScreen` unconditionally navigated signed-out visitors to `context.go('/login')`. Clicking `"Create account"` on `https://dormdost.com/home/` therefore loaded `/register#/splash` and dumped the user onto `/register#/login` (the Sign-In screen) instead of Registration.
- **Steps to Reproduce:** Visit `https://dormdost.com/home/` and click `"Create account"` or `"Register as an owner"`.
- **Actual Impact on Users:** Broken primary acquisition funnel on the public website; new students and room owners clicking Register land on Sign In with a malformed `/register#/login` URL.
- **Recommended Fix:** Bridge clean signed-out pathname entries (`/register`, `/login`, `/forgot-password`, `/phone-auth`) in `web/index.html` via `history.replaceState` to `/#/splash?next=<route>` and honor allowlisted signed-out routes via `resolveSignedOutEntryRoute(widget.nextAuthRoute)` in `SplashScreen` after running update, maintenance, and launch-pincode checks (implemented).
- **Verification Method:** Verified via `test/splash_startup_test.dart`, `npm run web:html:check`, `flutter build web --release`, and `npm run web:seo:check`.

---

### [P1-02] Session Lockout Trap on Role Selection & Mandatory Phone Linking Screens
- **Severity:** **P1 — High** *(FIXED IN CODE)*
- **Affected Location:** [lib/features/auth/presentation/screens/role_selection_screen.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/auth/presentation/screens/role_selection_screen.dart), [lib/features/auth/presentation/screens/phone_verification_screen.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/auth/presentation/screens/phone_verification_screen.dart), [lib/core/routing/app_router.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/core/routing/app_router.dart#L118-L176)
- **Technical Explanation:** When an authenticated user has not yet claimed a role (`!profile.roleClaimed`) or has not yet linked a verified phone number (`!session.hasVerifiedPhone`), `resolveAuthRedirect` strictly redirects every route to `/role-selection` or `/verify-phone?mode=link`. Neither screen rendered a Sign-Out / Switch-Account action. On `/verify-phone?mode=link`, tapping the back arrow simply caused `resolveAuthRedirect` to bounce the user right back to `/verify-phone?mode=link`.
- **Steps to Reproduce:** Sign in with Google using the wrong Google account (or encounter a phone number already linked to another account) and attempt to switch accounts.
- **Actual Impact on Users:** Users who pick the wrong Google/email account or cannot link a phone number are permanently trapped in the session unless they clear browser site data or uninstall/reinstall the mobile app.
- **Recommended Fix:** Add a `"Use a different account"` action calling `signOutAndGoToLogin(context, ref)` on `RoleSelectionScreen` and on `PhoneVerificationScreen` when `_isLinking` is true (implemented).
- **Verification Method:** Verified across all screen sizes and `1.6x` font scale in `test/role_choice_layout_test.dart` and `test/button_audit_test.dart`.

---

### [P1-03] Unused `NSLocationAlwaysAndWhenInUseUsageDescription` in iOS `Info.plist` & Stale Xcode `.xcconfig` Build Failure
- **Severity:** **P1 — High** *(FIXED IN CODE & WORKSTATION CONFIG)*
- **Affected Location:** [ios/Runner/Info.plist](file:///Users/shauryaprataprai/Desktop/DormDost/ios/Runner/Info.plist#L50-L56), [tools/enable_quiet_xcode_builds.sh](file:///Users/shauryaprataprai/Desktop/DormDost/tools/enable_quiet_xcode_builds.sh)
- **Technical Explanation:**
  1. `ios/Runner/Info.plist` declared `NSLocationAlwaysAndWhenInUseUsageDescription` even though DormDost only requests foreground When-In-Use location (`Geolocator.requestPermission()` while in foreground during launch-area detection and owner listing pin placement) and declares no `UIBackgroundModes` for `location`. Apple App Store Review rejects apps declaring Always-Location permission keys without justified background location functionality under Guideline 5.1.1.
  2. Baseline execution of `flutter build ios --release --no-codesign` failed immediately because `tools/enable_quiet_xcode_builds.sh` had previously written `OverridingXCConfigPath = /Users/shauryaprataprai/Desktop/StayServe/ios/Flutter/XcodeWarnings.xcconfig` into `com.apple.dt.Xcode` user defaults before the workspace folder was renamed from `StayServe` to `DormDost`.
- **Actual Impact on Users:** Immediate iOS build failure on the release workstation and high likelihood of App Store metadata/plist rejection.
- **Recommended Fix:** Remove `NSLocationAlwaysAndWhenInUseUsageDescription` from `ios/Runner/Info.plist` (retaining `NSLocationWhenInUseUsageDescription`), enhance `tools/enable_quiet_xcode_builds.sh --check` to warn when the configured `.xcconfig` path does not exist, and re-point `OverridingXCConfigPath` to `DormDost` (implemented).
- **Verification Method:** Verified via `test/ios_release_readiness_test.dart` and a clean `flutter build ios --release --no-codesign` producing `build/ios/iphoneos/Runner.app` (59.8 MB).

---

### [P2-01] Restrictive Email Regex Rejected `+` Subaddressing and Academic/Modern TLDs (`> 4` Characters)
- **Severity:** **P2 — Medium** *(FIXED IN CODE)*
- **Affected Location:** [lib/core/utils/validators.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/core/utils/validators.dart#L27-L44)
- **Technical Explanation:** `AppValidators.validateEmail` used `^[\w-\.]+@([\w-]+\.)+[\w-]{2,4}$`, rejecting any email with `+` subaddressing (`student+pg@gmail.com`) and any domain TLD longer than 4 characters (`.college`, `.university`, `.academy`, `.school`, `.hostel`, `.online`), while erroneously accepting malformed local parts like `..@ab.cd`.
- **Actual Impact on Users:** University students and hostel operators with `.college` / `.university` / `.online` domains or Gmail `+` aliases were blocked from registering, logging in, or resetting passwords on the client even though `functions/src/otp.ts` accepted those addresses.
- **Recommended Fix:** Replace with an RFC-practical validator supporting `+` subaddressing and 2–63 character alphabetic TLDs while rejecting leading, trailing, or consecutive dots (implemented).
- **Verification Method:** Verified via unit tests in [test/validators_test.dart](file:///Users/shauryaprataprai/Desktop/DormDost/test/validators_test.dart).

---

### [P2-02] Global `TextScaler.linear(1.0)` Disabled OS Font Scaling Accessibility
- **Severity:** **P2 — Medium** *(FIXED IN CODE)*
- **Affected Location:** [lib/main.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/main.dart#L85-L93)
- **Technical Explanation:** `DormDostApp.build` wrapped the entire app in `MediaQuery.of(context).copyWith(textScaler: TextScaler.linear(1.0))`, overriding iOS Dynamic Type and Android system font-size accessibility settings across every screen (WCAG 1.4.4 Resize Text violation).
- **Actual Impact on Users:** Visually impaired users relying on OS-level larger text received forced `1.0x` text across the entire app.
- **Recommended Fix:** Replace the hardcoded `1.0` override with `MediaQuery.textScalerOf(context).clamp(minScaleFactor: 0.85, maxScaleFactor: 1.35)` so system text scaling works smoothly within layout-tested bounds (implemented).
- **Verification Method:** Verified via `flutter analyze` and all 781 widget/layout tests (`role_choice_layout_test.dart`, `logout_and_layout_test.dart`, `button_audit_test.dart`).

---

### [P2-03] Exact User GPS Coordinates Written to Release Logs
- **Severity:** **P2 — Medium** *(FIXED IN CODE)*
- **Affected Location:** [lib/features/auth/presentation/screens/splash_screen.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/auth/presentation/screens/splash_screen.dart#L482-L487) and `#L642-L647`
- **Technical Explanation:** `SplashScreen` passed raw `result.location!.latitude` and `result.location!.longitude` to `AppLogger.info(...)`, which invokes `debugPrint(...)`. Unlike `assert`, `debugPrint` executes in Flutter **release** builds, emitting exact user GPS coordinates to Android `logcat` and the browser DevTools console.
- **Actual Impact on Users:** Precise physical location coordinates leaked into persistent device/browser logs despite DormDost's strict server-side location-privacy architecture.
- **Recommended Fix:** Log only the resolved postal code (`pincode`) without raw latitude/longitude coordinates (implemented).
- **Verification Method:** Verified via code inspection and `test/splash_startup_test.dart`.

---

### [P2-04] `SplashScreen` Hardcoded `Colors.white` Background Made Dark-Mode Text Invisible
- **Severity:** **P2 — Medium** *(FIXED IN CODE)*
- **Affected Location:** [lib/features/auth/presentation/screens/splash_screen.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/auth/presentation/screens/splash_screen.dart#L1069-L1115)
- **Technical Explanation:** `SplashScreen` set `Scaffold(backgroundColor: Colors.white)` while rendering `AppConstants.appName`, `'Find your perfect stay'`, the error retry icon, and `_statusMessage` using `Theme.of(context)` text/icon colors (`onSurface`, which is light/near-white when `ThemeMode.dark` or dark system theme is active).
- **Actual Impact on Users:** Users in Dark Mode saw a blinding white splash screen with unreadable near-white title, status, and error text during startup or network retry states.
- **Recommended Fix:** Use `backgroundColor: theme.scaffoldBackgroundColor` (implemented).
- **Verification Method:** Verified via `test/splash_startup_test.dart` and `test/button_audit_test.dart`.

---

### [P2-05] Redundant Full-Collection Firestore Queries in `AdminRepository.getStats()` & Unbounded Admin/Cleanup Scans
- **Severity:** **P2 — Medium** *(Redundant Queries FIXED IN CODE; `.count()` / Index Scaling Documented in Section 16 & 18)*
- **Affected Location:** [lib/firebase/admin/admin_repository.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/firebase/admin/admin_repository.dart#L703-L795), [functions/src/admin.ts](file:///Users/shauryaprataprai/Desktop/DormDost/functions/src/admin.ts#L803-L806)
- **Technical Explanation:**
  1. `AdminRepository.getStats()` executed 6 parallel Firestore queries: full scans of `users`, `rooms`, `joinRequests`, and `commissionInvoices`, **plus** two additional filtered queries (`commissionInvoices` where `status == pending` and `joinRequests` where `status == adminReviewed`) whose exact documents were already downloaded in the same `Future.wait`!
  2. Furthermore, `watchStats()` subscribes to `_firestore.collection('users').snapshots()` and re-invokes `getStats()` whenever any user document changes (including FCM token refreshes or profile edits), multiplying Firestore read billing as user count grows.
  3. `deletePersonalBlocks` (`functions/src/admin.ts:803`) scans `db.collectionGroup('blockedUsers').orderBy('__name__')` across every user's block subcollection during account deletion because `blockedUsers` documents do not store a `blockedUid` field for equality filtering.
- **Actual Impact on Users:** Excess Firestore document read charges and slower Admin Overview loading as collections grow past thousands of documents.
- **Recommended Fix:** Immediately eliminate the 2 redundant Firestore queries in `getStats()` by computing `joinedRooms` and `pendingInvoices` from the already-fetched `requestsSnap` and `invoicesSnap` snapshots (implemented — 33% reduction in queries per refresh), and migrate `getStats()` to Firestore `.count()` / server-maintained counters before scaling past 5,000+ users.
- **Verification Method:** Verified via `flutter analyze` and `test/button_audit_test.dart` (`AdminDashboardScreen`).

---

### [P2-06] iOS Push Notifications Missing APNs `sound: 'default'` & Unregistered `fcmToken` Never Pruned
- **Severity:** **P2 — Medium** *(FIXED IN CODE — Needs Functions Deploy)*
- **Affected Location:** [functions/src/notifications.ts](file:///Users/shauryaprataprai/Desktop/DormDost/functions/src/notifications.ts#L220-L280)
- **Technical Explanation:** `pushToDevice` configured Android notification channel/priority settings (`dormdost_notifications`, `priority: 'high'`) but omitted the `apns.payload.aps.sound` field. On iOS, FCM notifications without an explicit `aps.sound` arrive silently without playing the system notification tone. Additionally, when FCM rejected a stale device token with `messaging/registration-token-not-registered` or `messaging/invalid-registration-token`, the error was logged and ignored, leaving dead tokens on `users/{uid}.fcmToken` indefinitely.
- **Actual Impact on Users:** iOS students and room owners missed time-sensitive booking approvals and payment alerts because push notifications vibrated/appeared silently; Cloud Functions repeatedly paid FCM RPC latency on uninstalled app tokens.
- **Recommended Fix:** Include `apns: { payload: { aps: { sound: 'default' } } }` on `messaging.getMessaging().send(...)` and transactionally delete `users/{uid}.fcmToken` when it still equals the rejected token on `registration-token-not-registered` / `invalid-registration-token` (implemented).
- **Verification Method:** Verified via TypeScript compilation (`npm --prefix functions run build`) and `npm run test:callables` (1,600/1,600 checks passing).

---

### [P2-07] Uncached Network Images Without Error Handlers & Missing `"Change Password"` on `StudentProfileScreen`
- **Severity:** **P2 — Medium** *(FIXED IN CODE)*
- **Affected Location:** [lib/features/students/presentation/screens/student_profile_screen.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/students/presentation/screens/student_profile_screen.dart#L43-L86), [lib/features/admin/presentation/screens/admin_rooms_screen.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/admin/presentation/screens/admin_rooms_screen.dart#L358-L375)
- **Technical Explanation:**
  1. `StudentProfileScreen` rendered the profile avatar with a raw `CircleAvatar(backgroundImage: NetworkImage(...))` without `onBackgroundImageError` or disk caching (throwing unhandled image stream exceptions if a Storage token expired or returned 403/404), and omitted the `"Change Password"` action tile and phone-only account subtitle present on `OwnerProfileScreen`.
  2. `_AdminRoomCard` rendered room thumbnails with raw `Image.network(room.primaryImage)` without `errorBuilder` or caching instead of `AppImage`.
- **Actual Impact on Users:** Students had no in-app `"Change Password"` entry on their profile (unlike room owners), phone-only student profiles showed a blank email line under their name, and broken room/avatar URLs caused uncaught image errors and redundant bandwidth usage.
- **Recommended Fix:** Use `AppAvatar` and add `"Change Password"` (with phone-only account guard) on `StudentProfileScreen`; replace raw `Image.network` with `AppImage` in `_AdminRoomCard` (implemented).
- **Verification Method:** Verified via `test/logout_and_layout_test.dart` and `test/button_audit_test.dart` (`StudentProfileScreen — 11 buttons`, `AdminRoomsScreen`).

---

### [P3-01] Stale Booking Copy Referencing Removed `"Student Confirms"` Step & Raw `**once**` Markdown Literal
- **Severity:** **P3 — Low** *(FIXED IN CODE)*
- **Affected Location:** [lib/features/owners/presentation/screens/owner_profile_screen.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/owners/presentation/screens/owner_profile_screen.dart#L251-L273), [lib/features/admin/presentation/screens/admin_settings_screen.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/admin/presentation/screens/admin_settings_screen.dart#L200-L212), [functions/src/requests.ts](file:///Users/shauryaprataprai/Desktop/DormDost/functions/src/requests.ts#L565-L577), [web/home/index.html](file:///Users/shauryaprataprai/Desktop/DormDost/web/home/index.html#L556)
- **Technical Explanation:** Plain Flutter `Text` rendered literal asterisks (`It is taken **once**`) in the Owner Profile fee dialog. In addition, Owner Profile, Admin Settings, and the `createJoinRequest` push notification still told owners that payment happens *"after the student confirms the request"*, even though the current server flow transitions directly from owner acceptance (`ownerConfirmed`) to Razorpay fee payment. Similarly, `web/home/index.html` still referred to manually *"Record the payment reference"* from the pre-Razorpay flow.
- **Actual Impact on Users:** Owners waiting for a non-existent intermediate *"student confirms"* step before paying the platform fee could allow their accepted booking to auto-expire after 3 days.
- **Recommended Fix:** Remove literal `**` markdown markers and align all four descriptions with the live `owner approves → payer pays via Razorpay → automatic confirmation` workflow (implemented).
- **Verification Method:** Verified via `test/owner_profile_fee_test.dart`, `npm run web:html:check`, and `npm run test:callables`.

---

### [P3-02] Signed-In `"Change Password"` Flow Showed `"Remember your password? Sign In"` & Navigated to `/login`
- **Severity:** **P3 — Low** *(FIXED IN CODE)*
- **Affected Location:** [lib/features/auth/presentation/screens/forgot_password_screen.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/auth/presentation/screens/forgot_password_screen.dart#L152-L238)
- **Technical Explanation:** When a signed-in Student or Owner opened `/forgot-password` from their Profile (`ownAccount == true`), `ForgotPasswordScreen` locked the email field and changed the heading to `"Change Password"`, but the footer still displayed `"Remember your password? Sign In"` and the success screen displayed `"Back to Sign In"` (`context.go('/login')`, which immediately bounced via `resolveAuthRedirect` to their home dashboard instead of returning to Profile).
- **Actual Impact on Users:** Confusing copy and jarring navigation bounce when changing a password while already logged in.
- **Recommended Fix:** Show `"Back to Profile"` (popping the route when `context.canPop()`) whenever `ownAccount` is `true` (implemented).
- **Verification Method:** Verified via `flutter analyze` and `test/button_audit_test.dart`.

---

### [P3-03] `robots.txt` Missing Auth/Support Disallows, Legal Footers Missing `/sample-invoice/`, & Duplicate `pubspec.yaml` Assets
- **Severity:** **P3 — Low** *(FIXED IN CODE)*
- **Affected Location:** [web/robots.txt](file:///Users/shauryaprataprai/Desktop/DormDost/web/robots.txt), [web/terms/index.html](file:///Users/shauryaprataprai/Desktop/DormDost/web/terms/index.html#L74-L97), [web/privacy-policy/index.html](file:///Users/shauryaprataprai/Desktop/DormDost/web/privacy-policy/index.html#L119), [pubspec.yaml](file:///Users/shauryaprataprai/Desktop/DormDost/pubspec.yaml#L137-L140)
- **Technical Explanation:** `web/robots.txt` disallowed `/login` and `/verify-otp` but omitted `/phone-auth`, `/verify-phone`, and `/support`. `web/terms/index.html` and `web/privacy-policy/index.html` omitted `/sample-invoice/` from their footer navigation (unlike the other 6 public pages), `web/terms/index.html` only mentioned account deletion by contacting support, and `pubspec.yaml` listed `assets/images/logo.png` and `assets/images/logo_minimal.png` redundantly alongside `assets/images/`.
- **Actual Impact on Users:** Minor SEO crawl hygiene, footer navigation inconsistency across legal pages, and redundant `pubspec.yaml` asset declarations.
- **Recommended Fix:** Added `/phone-auth`, `/verify-phone`, and `/support` to `web/robots.txt`, added `/sample-invoice/` to both legal footers, updated Section 8 of `web/terms/index.html` to mention in-app profile account deletion, and deduplicated `pubspec.yaml` assets (implemented).
- **Verification Method:** Verified via `test/web_seo_test.dart`, `test/web_branding_test.dart`, `npm run web:html:check`, and `npm run web:seo:check`.

---

## 5. Potential Vulnerabilities & Architectural Risks

These items are architectural exposures, operational misconfigurations, or launch risks that require infrastructure action, Apple Developer provisioning, or deliberate architectural decisions rather than isolated UI/logic patches.

### [P0-02] Live Firebase Auth Anonymous Sign-In Enabled, Auth reCAPTCHA `OFF`, and `APP_CHECK_ENFORCE=false`
- **Severity:** **P0 — Critical** *(Tooling Guard Fixed; Live Console/CLI Hardening Required Before Launch)*
- **Affected Location:** Live Firebase Identity Toolkit config (`myfirstapp-fa30f52b`), [tools/firebase_identity_config.mjs](file:///Users/shauryaprataprai/Desktop/DormDost/tools/firebase_identity_config.mjs), [functions/src/appCheck.ts](file:///Users/shauryaprataprai/Desktop/DormDost/functions/src/appCheck.ts#L31-L55), `functions/.env`
- **Technical Explanation:** Read-only inspection of live Firebase Identity Toolkit configuration revealed:
  1. `signIn.anonymous.enabled = true`: DormDost never uses Anonymous Auth anywhere in `lib/`, yet any script using the public Firebase Web API key can call `accounts:signUp` with an empty payload to create unlimited anonymous Auth accounts—each firing the `onUserCreate` Cloud Function and writing a `users/{uid}` document in Firestore.
  2. `recaptchaConfig = {}` (`emailPasswordEnforcementState=OFF`, `phoneEnforcementState=OFF`, `useSmsBotScore=false`, `useSmsTollFraudProtection=false`) while SMS region policy allows 10 countries (`IN, AE, US, GB, CA, AU, SG, QA, SA, MY`).
  3. `APP_CHECK_ENFORCE` is unset (`false`) in `functions/.env`, so Cloud Functions accept unverified clients without an App Check token.
- **Actual Impact on Users & Operator:** High financial DoS risk on Firebase Blaze billing (SMS Pumping / International Toll Fraud across 10 countries + automated `onUserCreate` Firestore/Functions amplification) and unthrottled credential-stuffing surface.
- **Recommended Fix:**
  1. Run `node tools/firebase_identity_config.mjs --apply` to disable Anonymous Auth (`signIn.anonymous.enabled: false`) and wipe test phone numbers.
  2. Enable Firebase Auth SMS Bot / Toll-Fraud Protection (or restrict `smsRegionConfig` strictly to `["IN"]` at launch unless international numbers are required on day one).
  3. Complete iOS App Attest entitlement (`P1-05`), verify Play Integrity SHA-256 + App Check token metrics in Firebase Console for 24–48h, and set `APP_CHECK_ENFORCE=true`.

---

### [P1-04] Maintenance Mode and Launch-Pincode Geofence Enforced Only in Client `SplashScreen`
- **Severity:** **P1 — High** *(Architectural Risk — Outstanding)*
- **Affected Location:** [lib/features/auth/presentation/screens/splash_screen.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/auth/presentation/screens/splash_screen.dart#L202-L315), [lib/core/routing/app_router.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/core/routing/app_router.dart), `functions/src/requests.ts`, `functions/src/rooms.ts`
- **Technical Explanation:** Both the platform `maintenanceMode` switch (`publicSettings/platform` + Remote Config) and the `LaunchPincodeConfig` geofence (`publicSettings/launch`) are evaluated **only inside `SplashScreen`**.
  1. On Web, navigating directly to `https://dormdost.com/#/login`, `https://dormdost.com/#/register`, or refreshing an already-authenticated tab (`/#/student/home`, `/#/owner/dashboard`) never mounts `SplashScreen`, bypassing both maintenance mode and launch-pincode checks in the browser.
  2. On the backend, neither `publishRoomListing` nor `createJoinRequest` reads `settings/platform.maintenanceMode` or checks `location.pincode` against `publicSettings/launch`. Furthermore, `_acceptManualPincode` on `SplashScreen` trusts any user-typed allowed pincode.
- **Actual Impact on Users:** Toggling `"Maintenance Mode"` in Admin → Settings will **not** halt active sessions or direct hash-URL web visitors from creating bookings, publishing listings, or initiating Razorpay orders.
- **Recommended Fix:** Enforce `settings/platform.maintenanceMode` inside mutating Cloud Functions (`createJoinRequest`, `respondToJoinRequest`, `createRazorpayOrder`, `createRazorpayPaymentLink`, `publishRoomListing`, `updateRoomListing`) and track a session-scoped `splashGateCompletedProvider` in `AppRouter.redirect` so direct hash links route through `/splash?next=...` once per session.

---

### [P1-05] Missing iOS App Attest Entitlement Blocking Full App Check Enforcement
- **Severity:** **P1 — High** *(Outstanding Launch Dependency)*
- **Affected Location:** [ios/Runner/Runner.entitlements](file:///Users/shauryaprataprai/Desktop/DormDost/ios/Runner/Runner.entitlements), [lib/firebase/app_check_activation.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/firebase/app_check_activation.dart#L79)
- **Technical Explanation:** `lib/firebase/app_check_activation.dart` configures `AppleAppAttestWithDeviceCheckFallbackProvider()` for iOS release builds (`kReleaseMode`), which is the recommended production provider. However, `ios/Runner/Runner.entitlements` currently contains only `aps-environment` and does **not** declare `com.apple.developer.devicecheck.appattest-environment` (`production`). Without that entitlement enabled on the App ID (`com.dormdost.dormdost`) in Apple Developer Portal and present in `Runner.entitlements`, App Attest attestation silently falls back to weaker DeviceCheck or fails if App Attest is required in Firebase Console.
- **Actual Impact on Users:** If `APP_CHECK_ENFORCE=true` is enabled in Firebase Console / Cloud Functions before adding the entitlement and registering the Apple Team ID / Key in Firebase App Check, iOS users can fail App Check verification on every callable and database request.
- **Recommended Fix:** Enable App Attest on `com.dormdost.dormdost` in Apple Developer Portal, add `<key>com.apple.developer.devicecheck.appattest-environment</key><string>production</string>` to `ios/Runner/Runner.entitlements`, verify App Check registration for iOS (`App Attest` + `DeviceCheck`), Android (`Play Integrity` production signing certificate SHA-256), and Web (`reCAPTCHA Enterprise` domain allowlist for `dormdost.com`), then flip `APP_CHECK_ENFORCE=true`.

---

### [P1-06] Historically Committed `.mail_inbox.json` Bearer Token Rotation Verification
- **Severity:** **P1 — High** *(Manual Verification Required)*
- **Affected Location:** Documented in `README.md:381` and `DEPLOYMENT.md:1487`
- **Technical Explanation:** Repository documentation notes that a live mailbox bearer token file (`.mail_inbox.json`) was historically committed earlier in git history before being removed from HEAD and added to `.gitignore`. Although `.mail_inbox.json` is absent from the current working tree, removing a file from HEAD does not invalidate a live credential if git history was ever pushed or shared.
- **Actual Impact on Users & Operator:** Unauthorized access to the test/operational mailbox if the historical bearer token has not been revoked at the mail provider.
- **Recommended Fix:** Manually confirm at the mailbox provider that the historical `.mail_inbox.json` token has been permanently revoked/rotated before public launch.

---

### [P2-08] Sequential Double Razorpay Session Creation, Pre-Send Brevo OTP Quota Burn & Pricing Page Fee Discrepancy
- **Severity:** **P2 — Medium** *(Architectural & Operational Risks)*
- **Affected Location:** [lib/features/payments/presentation/widgets/platform_fee_sheet.dart](file:///Users/shauryaprataprai/Desktop/DormDost/lib/features/payments/presentation/widgets/platform_fee_sheet.dart#L155-L171), [functions/src/payments.ts](file:///Users/shauryaprataprai/Desktop/DormDost/functions/src/payments.ts#L1063-L1150), [functions/src/otp.ts](file:///Users/shauryaprataprai/Desktop/DormDost/functions/src/otp.ts#L710-L795), [web/pricing/index.html](file:///Users/shauryaprataprai/Desktop/DormDost/web/pricing/index.html#L48), `android/app/build.gradle.kts:89–97`
- **Technical Explanation:**
  1. **Payment Sheet Latency & Orphan Orders:** Opening `PlatformFeeSheet` sequentially calls `createRazorpayOrder` **and** `createRazorpayPaymentLink`. When Razorpay's `/v1/payments/qr_codes` endpoint is not enabled on the merchant account (returning HTTP 5xx, as documented in `DEPLOYMENT.md`), `createRazorpayPaymentLink` falls back to `/v1/payment_links`, causing **3 serial Razorpay API calls + 4 Firestore transactions** before the payment sheet finishes opening, and leaving an unused Razorpay Order whenever the payer scans the QR / Payment Link instead of opening Checkout.
  2. **Brevo Failure Burns User OTP Quota:** `sendOtp` (`otp.ts:710–795`) commits the 30-second cooldown and increments the 5-requests/hour counter in Firestore **before** calling Brevo's HTTP API. If Brevo returns a transient 5xx/timeout (`delivered: false`), the user still loses one of their 5 hourly attempts and must wait 30 seconds to retry.
  3. **Commercial Fee Mismatch (`30%` vs `15%`):** `web/pricing/index.html` and `web/sample-invoice/index.html` advertise an illustrative/current **30%** platform fee (`functions/.env` `PLATFORM_FEE_PERCENTAGE=30`), whereas `DEPLOYMENT.md:326` documents that live Firestore `settings/platform.commissionPercentage` is set to **15%**. While `/pricing/` notes that the exact percentage is shown before payment, advertising double the actual live rate on `/pricing/` hurts owner/student conversion and creates commercial confusion.
  4. **Android R8 Code Shrinking Disabled:** `android/app/build.gradle.kts` leaves `isMinifyEnabled` / `isShrinkResources` off on `release`. While this avoids missing-keep-rule crashes from `razorpay_flutter`, it ships unminified DEX bytecode (~27.7 MB `arm64-v8a` APK).

---

### [P3-04] DNS SPF Brevo Alignment, DMARC Enforcement, Legacy `stayserve.co.in` Hosting Domains & Workspace Hygiene
- **Severity:** **P3 — Low** *(Operational Hygiene)*
- **Affected Location:** Live DNS (`dormdost.com`), Firebase Hosting custom domains, `firebase.json`, local macOS `~/Desktop/DormDost`
- **Technical Explanation:**
  1. **SPF Missing Brevo Include:** Live `TXT` on `dormdost.com` is `v=spf1 include:_spf.mx.cloudflare.net include:_spf.firebasemail.com ~all`. While `brevo1._domainkey.dormdost.com` and `brevo2._domainkey.dormdost.com` DKIM CNAMEs are active (so DKIM passes), if Brevo uses `dormdost.com` in the `Return-Path` bounce domain, SPF lacks `include:spf.sendinblue.com`. DMARC (`_dmarc.dormdost.com`) is currently `v=DMARC1; p=none; rua=mailto:rua@dmarc.brevo.com` (monitoring only, no quarantine/reject).
  2. **Hosting Custom Domain Hygiene:** Read-only `node tools/domain_cutover.mjs status` confirmed `dormdost.com` and `www.dormdost.com` are `HOST_ACTIVE` + `CERT_ACTIVE`, but reported recommended `_acme-challenge` TXT records for smooth future certificate renewals and showed legacy `stayserve.co.in` / `www.stayserve.co.in` domains still attached in `OWNERSHIP_MISSING` state.
  3. **Hosting CSP & Cache-Control:** `firebase.json` sets strong baseline headers (`HSTS`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, and `Content-Security-Policy: frame-ancestors 'none'`), and sets `Cache-Control: public, max-age=3600` on `/robots.txt` and `/sitemap.xml`, but does not set explicit `no-cache` on `index.html` / `flutter_service_worker.js` to guarantee instant SPA asset rollouts after deployment.
  4. **iCloud Desktop Duplicate Artifacts & Node Engine Drift:** Hosting the repo inside macOS iCloud-synced `~/Desktop` generated duplicate Finder conflict directories (`build 3`, `checksums 2.lock`). Local Node is `v26.13.1` vs `functions/package.json` `"engines": { "node": "22" }`, and legacy `stayserve.iml` remains in the project root.

---

## 6. Security Assessment

| Control Area | Finding / Posture | Status |
|---|---|---|
| **Secrets in Source / Client Bundles** | No private API keys, Razorpay secrets, Brevo keys, or service-account JSONs are hardcoded in `lib/`, `web/`, `android/`, or `ios/`. `functions/.env` is gitignored (`firebase_options.dart` and reCAPTCHA site key are public client identifiers by design). Historical `.mail_inbox.json` rotation requires manual confirmation (`P1-06`). | **GOOD (Verify `P1-06`)** |
| **Firestore Security Rules (`firestore.rules`)** | Default-deny (`allow read, write: if false` fallback). Strict separation of `users`, `rooms`, `roomDrafts`, `roomPrivate` (completely client-inaccessible), `joinRequests` (server-only writes), `payments` (client read-only for booking parties, zero client writes), `commissionInvoices` (admin-only status mutation), `conversations` (opaque admin support privacy + deletion fence), and `notifications` (client can update `isRead`/`readAt` only). **334/334 rule tests passed.** | **STRONG** |
| **Storage Security Rules (`storage.rules`)** | Default-deny. Room photos (`rooms/{ownerId}/{roomId}/{fileName}`) require authenticated active `owner`, `dormDostVerifiedPhone` custom claim, 5 MB limit, `image/jpeg\|png\|webp`, and valid room/draft ownership. Profile images (`profiles/{userId}/{fileName}`) require active owner of `userId` and 5 MB image check; server further validates magic bytes (`PNG`/`JPEG`/`RIFF-WEBP`) in `profileMedia.ts` and `rooms.ts`. **51/51 Storage rule tests passed.** | **STRONG** |
| **IDOR & Privilege Escalation** | `users/{uid}` rules block client modification of `role`, `roleClaimed`, `isActive`, `emailVerified`, `phoneVerified`, `deletionState`, and `registrationCompleted`. Every admin and booking callable re-verifies live Firestore role/activation **inside** the transaction (`canActAsAdmin`, `assertLiveBookingParticipants`). | **STRONG** |
| **Location & PII Privacy** | Exact room coordinates and street addresses are isolated in `roomPrivate/{roomId}` (`ROOM_LOCATION_STAGE=private`) and disclosed via `getRoomVisitDetails` only after booking acceptance. Admin UIDs are hidden from support threads via `adminSupportIdentityFor`. Server logs mask emails/phones (`maskPii.ts`); client release GPS logging leak (`P2-03`) was fixed during this audit. | **STRONG (Fixed `P2-03`)** |
| **Live Auth Surface & Bot Protection** | **CRITICAL GAP (`P0-01`, `P0-02`):** Live Firebase Auth currently has 5 fictional test phone numbers active, Anonymous Auth enabled, Auth reCAPTCHA `OFF`, and `APP_CHECK_ENFORCE=false`. | **BLOCKER (`P0-01`, `P0-02`)** |
| **Web Security Headers & Storage CORS** | `https://dormdost.com` serves `Strict-Transport-Security` (1 year + `includeSubDomains`), `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Permissions-Policy: geolocation=(self), camera=(), microphone=(), payment=(self)`. `storage.cors.json` restricts origins to `https://dormdost.com` and Firebase Hosting domains (no `*` or `localhost`). | **GOOD** |

---

## 7. Firebase Assessment

- **Cloud Functions Inventory:** 39 modular TypeScript source files compiling cleanly (`tsc`) and exporting HTTPS callables, `razorpayWebhook` (`onRequest`), Auth lifecycle triggers (`onUserCreate`, `onUserDelete`), and Cloud Scheduler workers (`retryPendingRazorpayRefunds`, `reconcileRazorpayPaymentLinks`, `autoCloseStaleBookingRequests`, `processScheduledDeletions`, `processAccountDeletionJobs`, `processRoomPhotoCleanupJobs`, `processRoleClaimPublicationJobs`, `processRegistrationRollbackOperations`).
- **Firestore Indexes (`firestore.indexes.json`):** 24 composite indexes + 4 field overrides (`blockedUsers`, `rooms.ownerId`, `roomDrafts.ownerId`). Verified by `tools/firestore_indexes_test.mjs` (2/2) and full callable query execution in the Firestore emulator.
- **Database Consistency & Batched Cleanup:** Multi-document transitions use atomic Firestore transactions (`db.runTransaction`), and large cleanups page in chunks of 300 reads / 400 batch writes (`functions/src/batches.ts`, 14/14 batch tests passing).
- **Billing & Cost Risks:**
  1. **SMS Toll Fraud (`P0-02`):** Highest immediate billing threat until test phone numbers/anonymous auth are disabled and SMS bot protection + App Check are enabled.
  2. **Admin Stats Watch Listener (`P2-05`):** Eliminated 2 redundant full-collection queries in `AdminRepository.getStats()` during this audit, but `watchStats()` still reads 4 collections when `users` changes; migrate to `.count()` aggregations as dataset grows.
- **Backup & Recovery Strategy:** **NOT CONFIGURED IN REPO (`NEEDS MANUAL VERIFICATION`).** No scheduled Firestore PITR (Point-in-Time Recovery) or automated GCS export schedule is codified in repository scripts/IaC. Enable Firestore PITR (7-day window) and daily scheduled backups on `(default)` before accepting real customer payments.

---

## 8. Authentication Assessment

- **Supported Flows Audited:**
  1. **Email + Password Registration:** Creates Firebase Auth user → sends 6-digit Brevo OTP (`sendOtp`) → verifies SHA-256 salted OTP (`verifyOtp` + `completeRegistration`) → links mandatory verified phone via Firebase Phone Auth (`/verify-phone?mode=link`) → claims locked role (`student` or `owner`).
  2. **Google Sign-In:** OAuth configured on live project (`google.com: enabled=true, clientIdConfigured=true`; `dormdost.com` present in Firebase `authorizedDomains`). New Google users link a verified phone number and choose their role once on `/role-selection`.
  3. **Phone OTP Sign-In:** Normalizes Indian (`+91`) and international E.164 numbers, verifies Firebase SMS challenge, records server-side `phoneVerificationProofs`, and publishes `dormDostVerifiedPhone` custom claim.
  4. **Password Reset & Change Password:** Handled via Firebase Auth reset email (`sendPasswordResetEmail`), guarded for phone-only accounts on both Owner and Student profiles (`P2-07`), with dedicated signed-in navigation (`P3-02`).
  5. **Logout & Session Persistence:** `authSessionProvider` tracks generation tokens so rapid logout → re-login transitions never replay stale profile stream events (`auth_session_relogin_test.dart`).
  6. **Account Deletion (`P0-03`):** Implemented end-to-end via `deleteMyAccount` callable with read-only active-booking/tenancy preflight (`scanAccountDeletionBlockers`), durable `accountDeletionJobs` cleanup of rooms, drafts, private locations, Storage objects, conversations, reviews, notifications, OTP challenges, and Firebase Auth deletion.
- **Email & Brevo OTP Assessment:**
  - Cryptographically random 6-digit OTP (`crypto.randomInt(0, 1_000_000)`), hashed with SHA-256 (`otp:v1:<salt>:<code>`), 10-minute TTL, 5 max verification attempts, 30-second resend cooldown, and 5 sends/hour rate limit.
  - Silent failure protection: `sendOtp` returns `delivered: false` with actionable messages when Brevo fails instead of pretending the email arrived, though quota is incremented prior to the HTTP call (`P2-08`).
  - Sender domain `no-reply@dormdost.com` has active Brevo DKIM CNAMEs (`brevo1._domainkey`, `brevo2._domainkey`) and DMARC (`p=none`), while SPF should add `include:spf.sendinblue.com` (`P3-04`).

---

## 9. Payment Readiness (Razorpay)

- **Live Key Mode Detected:** `functions/.env` configures live Razorpay credentials (`rzp_live_*` key ID, secret, and webhook secret). *No secret values were printed or tested against live Razorpay servers during this audit.*
- **Security & Correctness Strengths:**
  - **100% Server-Computed Amounts:** Order amounts (in paise, `INR`) and fee payer (`owner` vs `student`) are computed inside Firestore transactions from `monthlyRentAtJoin` and `commissionPercentageAtJoin`; client-supplied amounts do not exist in callable payloads.
  - **Dual Cryptographic Verification:** `verifyRazorpayPayment` verifies `HMAC-SHA256(orderId + "|" + paymentId, keySecret)` with `crypto.timingSafeEqual` **and** fetches the payment entity directly from Razorpay's REST API (`fetchRazorpayPayment`) to confirm `status === 'captured'`, exact amount, currency (`INR`), and `order_id` before settling.
  - **Webhook Signature Verification & Raw Body:** `razorpayWebhook` verifies `x-razorpay-signature` against `req.rawBody` using `RAZORPAY_WEBHOOK_SECRET` with constant-time comparison, returning `200` on duplicates/idempotent replays.
  - **Idempotency & Race Handling:** Deterministic order receipts (`dd_<requestId>`), `razorpayOrders/{orderId}` and `razorpayPaymentLinks/{linkId}` mappings, and transactional `settleVerifiedRazorpayPayment` ensure concurrent Checkout callback + Webhook delivery never double-increment `currentOccupancy` or duplicate `commissionInvoices`.
  - **Automatic Conflict Refunds:** If a payment is captured after a booking was cancelled, expired, blocked, or after the room filled up, the server automatically initiates a full Razorpay refund and persists `paymentRefunds/{paymentId}` (`pending` → `processed`) retried every 10 minutes by `retryPendingRazorpayRefunds`.
- **Pre-Launch Payment Items Requiring Verification / Alignment:**
  1. **Live Webhook Endpoint Registration (`NEEDS MANUAL VERIFICATION`):** Confirm in Razorpay Dashboard (Live Mode) that `https://us-central1-myfirstapp-fa30f52b.cloudfunctions.net/razorpayWebhook` is active and subscribed to `payment.captured`, `order.paid`, `payment_link.paid`, `qr_code.credited`, `payment.failed`, `refund.processed`, and `refund.failed`.
  2. **Pricing Page vs Live Admin Commission Alignment (`P2-08`):** Align `/pricing/` (`30%`) with live `settings/platform.commissionPercentage` (`15%` per runbook) so published commercial disclosures match live checkout charges.
  3. **Razorpay UPI QR Feature Enablement (`P2-08`):** Check with Razorpay support whether native `/v1/payments/qr_codes` can be enabled on the live merchant account to eliminate the failing primary call before `/v1/payment_links` fallback.

---

## 10. Android Readiness

- **Application ID & Versioning:** `com.dormdost.dormdost`, `versionName = "1.0.13"`, `versionCode = 14`, `minSdk = flutter.minSdkVersion`, `targetSdk = flutter.targetSdkVersion`, `compileSdk = flutter.compileSdkVersion`, Java/Kotlin 17.
- **Manifest & Permissions (`android/app/src/main/AndroidManifest.xml`):**
  - Declares only necessary permissions: `INTERNET`, `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION`, and `POST_NOTIFICATIONS`. Does **not** request `ACCESS_BACKGROUND_LOCATION`, `READ_MEDIA_IMAGES` (uses Android Photo Picker safely), or `REQUEST_INSTALL_PACKAGES`.
  - Configures default FCM notification channel `dormdost_notifications` matching `functions/src/notifications.ts`.
  - `android:allowBackup="false"` prevents unencrypted cloud auto-backup of local preferences/cache.
- **Signing & Release Artifacts Verified:**
  - `android/key.properties` loads release keystore outside VCS (`storeFile` verified locally without reading credentials).
  - `flutter build appbundle --release` **PASSED** → `DormDost-1.0.13.aab` (71.5 MB).
  - `flutter build apk --release --split-per-abi` **PASSED** → `armeabi-v7a` (26.1 MB), `arm64-v8a` (27.7 MB), `x86_64` (29.2 MB).
  - `dart run tools/check_release_apk_contents.dart` **PASSED** (verified `libapp.so` and `libflutter.so` in every ABI split).
  - `./android/gradlew -p android :app:lintDebug` **PASSED** (`0` lint errors).
- **Remaining Android Checklist Items:**
  - Register the **Google Play App Signing certificate SHA-256 & SHA-1** (not just the local upload key) in Firebase Project Settings for Google Sign-In and Play Integrity App Check (`NEEDS MANUAL VERIFICATION`).
  - Provide the web account-deletion information URL or instructions in Google Play Console Data Safety alongside the newly implemented in-app `"Delete Account"` button.
  - Note: Android App Links (`autoVerify="true"` intent-filters + `/.well-known/assetlinks.json`) are currently not configured; deep-linking relies on custom URL launches and FCM `FLUTTER_NOTIFICATION_CLICK` payloads (`NOT IMPLEMENTED` — non-blocking unless universal HTTPS deep links into mobile are desired).

---

## 11. iOS Readiness

- **Bundle ID & Team Configuration:** `PRODUCT_BUNDLE_IDENTIFIER = com.dormdost.dormdost` matches `GoogleService-Info.plist`; `IPHONEOS_DEPLOYMENT_TARGET = 15.0`; `DEVELOPMENT_TEAM = L2S72LAPVR` configured in `ios/Runner.xcodeproj/project.pbxproj`.
- **`Info.plist` & App Store Compliance:**
  - `CFBundleDisplayName = DormDost`, `ITSAppUsesNonExemptEncryption = false`.
  - Google Sign-In reversed client ID URL scheme (`com.googleusercontent.apps.379595736348-...`) matches `GoogleService-Info.plist`.
  - Clear purpose strings for `NSLocationWhenInUseUsageDescription`, `NSPhotoLibraryUsageDescription`, and `NSCameraUsageDescription`.
  - **Fixed (`P1-03`):** Removed unused `NSLocationAlwaysAndWhenInUseUsageDescription` that would have triggered App Store Review Guideline 5.1.1 rejection.
  - **Fixed (`P0-03`):** Added in-app `"Delete Account"` UI required by App Store Review Guideline 5.1.1(v).
- **Icons & Launch Assets:** All 15 `AppIcon.appiconset` PNGs (including `1024x1024` App Store icon) verified free of alpha channels (`pngColourType != 6`) and exact pixel dimensions via `test/ios_release_readiness_test.dart`.
- **Release Build Verification:** After repairing the stale workstation `OverridingXCConfigPath` (`P1-03`), `flutter build ios --release --no-codesign` **PASSED**, producing `build/ios/iphoneos/Runner.app` (59.8 MB).
- **Remaining iOS Launch Dependencies:**
  1. Add `com.apple.developer.devicecheck.appattest-environment` = `production` to `ios/Runner/Runner.entitlements` after enabling App Attest on the Apple App ID (`P1-05`).
  2. Verify APNs `.p8` Auth Key is uploaded in Firebase Console → Cloud Messaging for `com.dormdost.dormdost` (`NEEDS MANUAL VERIFICATION`).
  3. Archive and sign `.ipa` in Xcode with an Apple Distribution certificate & App Store provisioning profile for TestFlight verification (`NEEDS MANUAL VERIFICATION`).

---

## 12. Website Readiness (`https://dormdost.com`)

- **Live Endpoint & Domain Audit:**
  - Verified live HTTP `200 OK` across `/`, `/home/`, `/about/`, `/contact/`, `/pricing/`, `/refund-policy/`, `/sample-invoice/`, `/terms/`, `/privacy-policy/`, `/robots.txt`, `/sitemap.xml`, and `/favicon.ico`.
  - Verified `https://www.dormdost.com/` redirects via HTTPS `301` to `https://dormdost.com/`.
  - Public informational, pricing, refund, and legal pages are static HTML files served directly by Firebase Hosting without requiring authentication or JavaScript execution.
- **SEO, Accessibility & Branding:**
  - All 9 HTML files pass `html-validate` with zero errors.
  - Canonical tags, Open Graph metadata, JSON-LD `WebSite` / `Organization` / `WebPage` structured data, 8-URL `sitemap.xml`, multi-size `favicon.ico` + cache-busted `dormdost-icon-*.png` assets, and `robots.txt` rules all pass `tools/verify_web_seo.mjs`.
  - **Fixed (`P1-01`):** Repaired `/home/` registration CTAs (`href="/register"`) so visitors open `/register` after the startup gate instead of landing on Login at `/register#/login`.
  - **Fixed (`P3-01`, `P3-03`):** Updated stale payment-reference copy on `/home/`, added `/phone-auth`, `/verify-phone`, and `/support` disallows to `robots.txt`, added `/sample-invoice/` to `/terms/` and `/privacy-policy/` footers, and documented in-app account deletion in `/terms/`.

---

## 13. Performance Assessment

- **Startup & Navigation:** `SplashScreen` enforces bounded timeouts (`preflightTimeout = 30s`, location/pincode checks bounded with manual pincode escape hatch) and distinguishes genuine network errors from internal startup exceptions (`test/splash_startup_test.dart`).
- **Image Loading & Compression:** Room and profile uploads compress images client-side (`flutter_image_compress`) and cap file sizes at 5 MB (`storage.rules`). Display surfaces now consistently use `CachedNetworkImage`-backed `AppImage` and `AppAvatar` (`P2-07` fixed raw `NetworkImage` / `Image.network` stragglers on `StudentProfileScreen` and `_AdminRoomCard`).
- **Web Bundle & Wasm Readiness:** `flutter build web --release` tree-shakes `MaterialIcons` by 98.7% and `CupertinoIcons` by 99.7%, and passes Flutter's `--wasm` dry-run compatibility check.
- **Scalability Bottlenecks to Watch Post-Launch:**
  1. **Admin Dashboard Full-Collection Reads (`P2-05`):** Reduced from 6 to 4 queries in this audit, but still O(N) in total users, rooms, requests, and invoices whenever an admin has the Overview tab open.
  2. **Admin Cards N+1 Lookups:** `_AdminRoomCard` and `_AdminRequestCard` fetch individual user profiles/interaction details per visible list item; acceptable up to low hundreds of items, should be batched or denormalized as volume grows.
  3. **Account Deletion Block Scan:** `deletePersonalBlocks` performs a full `collectionGroup('blockedUsers')` scan per account deletion (`functions/src/admin.ts:803`); adding a `blockedUid` field + single-field collection-group index will turn this from O(total blocks) into O(blocks targeting deleted user).
  4. **Payment Sheet Dual Session Setup (`P2-08`):** Deferring `createRazorpayOrder` until the user taps *"Open Razorpay Checkout"* (or enabling Razorpay direct `/v1/payments/qr_codes`) will cut initial `PlatformFeeSheet` open latency by 50–65%.

---

## 14. Test Execution Results

Every command below was executed directly in `/Users/shauryaprataprai/Desktop/DormDost` during this audit. **No production data was mutated and no live payment transactions were performed.**

| Suite / Command | Result | Details |
|---|---|---|
| `flutter analyze` | **PASS** | `No issues found!` (0 errors, 0 warnings, 0 lints) |
| `flutter pub outdated` | **PASS (Info)** | 36 lockfile-upgradable, 19 major-constrained; FlutterFire release train intentionally pinned (`flutterfire_release_train_test.dart`) |
| `flutter test` | **PASS** | **781 / 781 tests passed** (includes 6 new regression tests for `P0-03`, `P1-01`, `P1-02`, `P1-03`, `P2-01` + full `button_audit_test.dart` across Student, Owner, Admin & Auth screens) |
| `npm --prefix functions run build` (`tsc`) | **PASS** | Clean TypeScript build (`0` errors) |
| `npm run test:functions` | **PASS** | All 10 Node unit test files + `test_batches.sh` (**14/14** Firestore emulator batch pagination tests) passed |
| `npm run test:callables` (`test_backend_callables.sh`) | **PASS** | `backend_callable_test.mjs` (**1,600/1,600**), `room_media_test.mjs`, `profile_media_test.mjs`, `security_hardening_test.mjs` (**30/30**), `live_phone_participants_test.mjs` (**60/60**) — **0 failures** |
| `npm run test:location-cli` | **PASS** | Private room location migration, verification & finalization CLI verified on Firestore emulator |
| `npm run test:rules` | **PASS** | **334 / 334** Firestore security rules assertions passed |
| `npm run test:storage-rules` | **PASS** | **51 / 51** Firebase Storage security rules assertions passed |
| `npm run test:indexes` / `test:domain` / `test:tools` | **PASS** | `2/2` index tests, `26/26` domain cutover tests, `11/11` CLI token & email DNS tests passed |
| `npm run web:html:check` | **PASS** | All 9 `web/**/*.html` pages validated (`0` HTML errors) |
| `flutter build web --release` + `npm run web:seo:check` | **PASS** | Production web bundle built cleanly; Wasm dry-run succeeded; `verify_web_seo.mjs` passed |
| `flutter build appbundle --release` | **PASS** | Built signed release bundle `DormDost-1.0.13.aab` (71.5 MB) |
| `flutter build apk --release --split-per-abi` + `check_release_apk_contents.dart` | **PASS** | Built 3 ABI split APKs (26.1–29.2 MB); `libapp.so` & `libflutter.so` verified in all 3 |
| `./android/gradlew -p android :app:lintDebug` | **PASS** | `BUILD SUCCESSFUL` (`0` Android lint errors) |
| `flutter build ios --release --no-codesign` | **PASS (Post-Fix)** | Failed on baseline due to stale `StayServe` Xcode `.xcconfig` override (`P1-03`); **succeeded post-fix** (`Runner.app`, 59.8 MB) |
| **Limitations / Not Executed** | **STATED** | Signed iOS `.ipa` archive requires interactive Apple Distribution provisioning/TestFlight upload; live `production_core_flow_smoke.mjs`, `firebase deploy`, and live Razorpay charges were intentionally **not** executed to preserve production data integrity. |

---

## 15. Fixes Implemented During This Audit

All fixes below are present in the working tree, covered by automated tests, and ready to commit and deploy:

1. **P0-01 / P0-02 — Production Firebase Identity Config Hardening (`tools/firebase_identity_config.mjs`, `tools/firebase_auth_providers.mjs`):**
   - Changed `firebase_identity_config.mjs` to enforce `signIn.anonymous.enabled: false` and `testPhoneNumbers: {}` (zero test numbers) by default, removed the hardcoded `'123456'` test code (requiring `--allow-test-phone-numbers` + `DORMDOST_TEST_PHONE_CODE` env var if ever used in staging), added SMS bot-protection `OFF` warnings, and extended `firebase_auth_providers.mjs status` to verify Google OAuth IdP status without printing `clientSecret`.
2. **P0-03 — Safe Self-Service Account Deletion End-to-End (`functions/src/admin.ts`, `functions/src/index.ts`, `lib/firebase/auth/auth_service.dart`, `lib/features/auth/presentation/providers/auth_provider.dart`, `student_profile_screen.dart`, `owner_profile_screen.dart`, `edit_profile_screen.dart`, `functions/test/backend_callable_test.mjs`, `test/account_deletion_sync_test.dart`, `test/support/audit_fakes.dart`):**
   - Implemented `deleteMyAccount` Cloud Function callable using read-only `scanAccountDeletionBlockers` preflight prior to `enqueueAccountDeletion` + `processAccountDeletionJob`; routed `AuthRepository.deleteAccount()` through `deleteMyAccount`; added confirmation-gated `"Delete Account"` buttons across Student Profile, Owner Profile, and Edit Profile (hidden for admins).
3. **P1-01 — Web Entry-Path Bridge for `/register` & Auth Routes (`web/index.html`, `lib/core/routing/app_router.dart`, `lib/features/auth/presentation/screens/splash_screen.dart`, `test/splash_startup_test.dart`):**
   - Bridged clean signed-out entry URLs (`/register`, `/login`, `/forgot-password`, `/phone-auth`) into `/#/splash?next=<route>` and added `resolveSignedOutEntryRoute` allowlist routing after startup gates complete.
4. **P1-02 — Session Escape Actions on Role Selection & Phone Linking (`role_selection_screen.dart`, `phone_verification_screen.dart`, `test/role_choice_layout_test.dart`):**
   - Added `"Use a different account"` sign-out buttons so users are never trapped in an incomplete Google/email/phone session.
5. **P1-03 — iOS `Info.plist` Background Location Key Removal & Xcode Build Repair (`ios/Runner/Info.plist`, `tools/enable_quiet_xcode_builds.sh`, `test/ios_release_readiness_test.dart`):**
   - Removed unused `NSLocationAlwaysAndWhenInUseUsageDescription`, added missing-file diagnostics to `enable_quiet_xcode_builds.sh --check`, and updated workstation `OverridingXCConfigPath` from `StayServe` to `DormDost`.
6. **P2-01 — Email Validation Fix (`lib/core/utils/validators.dart`, `test/validators_test.dart`):**
   - Updated `AppValidators.validateEmail` to accept `+` subaddressing and 2–63 character TLDs while rejecting consecutive/leading/trailing dots.
7. **P2-02 — Accessibility Font Scaling (`lib/main.dart`):**
   - Replaced `TextScaler.linear(1.0)` with `.clamp(minScaleFactor: 0.85, maxScaleFactor: 1.35)`.
8. **P2-03 & P2-04 — Splash Screen GPS Log Redaction & Dark Mode Background (`splash_screen.dart`):**
   - Redacted raw GPS coordinates from `AppLogger.info` calls and replaced hardcoded `Colors.white` with `theme.scaffoldBackgroundColor`.
9. **P2-05 — Redundant Admin Firestore Query Elimination (`lib/firebase/admin/admin_repository.dart`):**
   - Removed 2 duplicate `commissionInvoices` and `joinRequests` queries from `AdminRepository.getStats()`.
10. **P2-06 — iOS APNs Push Sound & Stale FCM Token Pruning (`functions/src/notifications.ts`):**
    - Added `apns.payload.aps.sound = 'default'` and transactional removal of dead `fcmToken` values on `registration-token-not-registered` / `invalid-registration-token`.
11. **P2-07 — Cached `AppAvatar` / `AppImage` & Student `"Change Password"` Parity (`student_profile_screen.dart`, `admin_rooms_screen.dart`):**
    - Upgraded `StudentProfileScreen` to `AppAvatar`, phone-only friendly header subtitle, and `"Change Password"` tile; upgraded `_AdminRoomCard` thumbnail to `AppImage`.
12. **P3-01, P3-02, P3-03 — Booking Fee Copy, Signed-In Password Reset Navigation, `robots.txt` & Legal Page Polish (`owner_profile_screen.dart`, `admin_settings_screen.dart`, `functions/src/requests.ts`, `forgot_password_screen.dart`, `web/home/index.html`, `web/robots.txt`, `web/terms/index.html`, `web/privacy-policy/index.html`, `pubspec.yaml`):**
    - Removed literal `**once**` markdown and obsolete `"student confirms"` / `"Record the payment reference"` wording, improved signed-in `"Back to Profile"` password reset flow, expanded `robots.txt` private route disallows, aligned legal footers and deletion terms, and deduplicated `pubspec.yaml` asset entries.

---

## 16. Outstanding Issues

| ID | Severity | Issue Summary | Action Owner |
|---|---|---|---|
| **P0-01** | **P0** | Live Firebase Auth still has 5 fictional test phone numbers active until `--apply` is run | DevOps / Operator |
| **P0-02** | **P0** | Live Firebase Auth still has Anonymous Auth enabled, SMS bot/reCAPTCHA protection `OFF`, and `APP_CHECK_ENFORCE=false` | DevOps / Operator |
| **P0-03 (Deploy)** | **P0** | `deleteMyAccount` Cloud Function and updated Flutter Web/Android/iOS builds must be deployed to live production | DevOps / Release |
| **P1-01 (Deploy)** | **P1** | Updated `build/web` must be deployed to Firebase Hosting (`firebase deploy --only hosting`) so live `https://dormdost.com/home/` `/register` CTAs work | DevOps / Release |
| **P1-04** | **P1** | Maintenance mode and launch-pincode geofence are enforced only in `SplashScreen` (bypassable via direct hash routes on Web and unenforced in mutating Cloud Functions) | Backend / Flutter |
| **P1-05** | **P1** | `ios/Runner/Runner.entitlements` lacks `com.apple.developer.devicecheck.appattest-environment` (`production`) required before flipping `APP_CHECK_ENFORCE=true` | iOS / Apple Portal |
| **P1-06** | **P1** | Confirm revocation/rotation of historically committed `.mail_inbox.json` bearer token at the mail provider | Security / Operator |
| **P2-05 (Scale)** | **P2** | `AdminRepository.watchStats()` still reads 4 full collections on user writes; `deletePersonalBlocks` scans unfiltered `collectionGroup('blockedUsers')` | Backend / Flutter |
| **P2-08** | **P2** | `PlatformFeeSheet` creates both Razorpay Order + QR/Link upfront; `sendOtp` burns quota before Brevo HTTP response; `/pricing/` shows `30%` vs `15%` live fee; Android R8 shrinking disabled | Payments / Product |
| **P3-04** | **P3** | Add `include:spf.sendinblue.com` to `dormdost.com` SPF record, detach legacy `stayserve.co.in` domains in Firebase Hosting, configure Firestore PITR backups, and move repo out of iCloud-synced `~/Desktop` | DevOps / Infra |

---

## 17. Launch Blockers

DormDost **must not** open to public traffic or submit final store binaries until these **6 mandatory gates** are completed in order:

1. **Wipe Live Test Phone Numbers & Disable Anonymous Auth (`P0-01`, `P0-02`):**
   Execute `node tools/firebase_identity_config.mjs --apply` against `myfirstapp-fa30f52b` and re-run `node tools/firebase_identity_config.mjs` to verify `anonymous=false` and `testPhoneNumbers=0`.
2. **Enable Firebase Auth SMS Bot / Toll-Fraud Protection (`P0-02`):**
   In Firebase Console → Authentication → Settings → SMS region policy & App verification, enable reCAPTCHA / SMS Fraud Protection and restrict allowed SMS regions strictly to required launch countries (recommend `IN` only at initial India launch).
3. **Deploy Updated Cloud Functions & Web Hosting (`P0-03`, `P1-01`, `P2-06`):**
   Deploy `functions` (activating `deleteMyAccount`, iOS APNs sound, dead FCM token cleanup, and updated booking notifications) and `hosting` (activating the `/register` CTA fix and updated legal/robots files), and bump `MIN_APP_VERSION` once matching mobile binaries are live.
4. **Complete iOS App Attest Entitlement & Enforce Firebase App Check (`P1-05`, `P0-02`):**
   Add `com.apple.developer.devicecheck.appattest-environment` = `production` to `ios/Runner/Runner.entitlements`, register Google Play App Signing SHA-256 (Android), App Attest/DeviceCheck (iOS), and reCAPTCHA Enterprise (`dormdost.com`), then set `APP_CHECK_ENFORCE=true` in Cloud Functions and enforce App Check on Firestore & Storage.
5. **Verify Live Razorpay Webhook & Align Published Pricing (`P2-08`):**
   Verify in Razorpay Live Dashboard that `razorpayWebhook` is active with matching webhook secret and all payment/refund events enabled, and align `/pricing/` (`30%`) with live `settings/platform.commissionPercentage` (`15%`) so users see consistent pricing.
6. **Enable Firestore Point-in-Time Recovery (PITR) & Confirm `.mail_inbox.json` Token Revocation (`Section 7`, `P1-06`):**
   Enable 7-day PITR + scheduled daily GCS backups on Firestore `(default)` and confirm revocation of the historical mailbox token.

---

## 18. Recommended Improvements (Post-Blocker / Early Launch Roadmap)

1. **Server-Enforced Maintenance Mode (`P1-04`):** Add a single shared `assertPlatformNotInMaintenance(tx)` check inside `createJoinRequest`, `createRazorpayOrder`, `createRazorpayPaymentLink`, and `publishRoomListing`, plus a session-scoped `splashGateCompletedProvider` check in `AppRouter`.
2. **Lazy Razorpay Order Creation (`P2-08`):** On Desktop Web where QR is primary, create only the UPI QR / Payment Link when `PlatformFeeSheet` opens and create the Razorpay Checkout Order lazily only when the user clicks *"Pay with Card / Netbanking / Checkout"*.
3. **Firestore `.count()` Aggregations for Admin Dashboard (`P2-05`):** Replace `AdminRepository.getStats()` full collection downloads with `AggregateQuery` (`.count()`) and debounce `watchStats()` to at most once every 30 seconds.
4. **Brevo Post-Send Quota Accounting (`P2-08`):** Refund or skip incrementing the 5/hour email OTP counter when `sendViaBrevo` fails with a network/5xx provider error so transient Brevo hiccups never lock out legitimate sign-ups.
5. **Email Deliverability Hardening (`P3-04`):** Update `dormdost.com` SPF TXT to `v=spf1 include:_spf.mx.cloudflare.net include:_spf.firebasemail.com include:spf.sendinblue.com ~all` and transition DMARC from `p=none` to `p=quarantine; pct=25` after reviewing Brevo `rua` reports.
6. **Android R8 Minification with Razorpay Keep Rules:** Add explicit ProGuard rules for `com.razorpay.**` and Firebase models, enable `isMinifyEnabled = true` and `isShrinkResources = true` in `android/app/build.gradle.kts`, and smoke-test release APK checkout on a physical Android device.
7. **Move Workspace Out of iCloud-Synced `~/Desktop`:** Relocate the working repository to `~/Projects/DormDost` (outside iCloud Drive sync) so macOS Finder never injects `build 3` or `.gradle` lockfile conflict duplicates during release builds.

---

## 19. Final Production-Readiness Verdict

### **VERDICT: CONDITIONAL NO-GO (READY FOR LAUNCH IMMEDIATELY AFTER COMPLETING THE 6 LAUNCH BLOCKERS IN SECTION 17)**

- **Codebase & Security Rules Quality:** **HIGH (Production-Grade after Audit Fixes).** Core booking transactions, Razorpay HMAC/API payment verification, automatic conflict refunds, room location privacy, security rules, self-service account deletion, accessibility, web SEO/CTA routing, and release builds (Android AAB/APK, iOS `.app`, Web) are verified and passing **100% of automated checks**.
- **Live Infrastructure Posture:** **BLOCKED UNTIL APPLIED.** Do **not** announce public availability while live Firebase Auth still has the 5 fictional test phone numbers active (`P0-01`), Anonymous Auth enabled (`P0-02`), SMS bot protection disabled (`P0-02`), App Check unenforced (`P0-02` / `P1-05`), and the new `deleteMyAccount` / web `/register` builds undeployed (`P0-03`, `P1-01`).

Once the 6 operational steps in **Section 17** are executed and verified against `DORMDOST_LAUNCH_CHECKLIST.md`, DormDost is technically ready for public launch.
