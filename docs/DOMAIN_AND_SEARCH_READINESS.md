# DormDost domain and Google Search readiness

Last reviewed: **2026-12-28**

This document records the domain and search readiness work for DormDost.

## Current state

- Firebase project: `myfirstapp-fa30f52b` (immutable project ID)
- Firebase Hosting site: `myfirstapp-fa30f52b` (immutable default site ID)
- Public custom domains:
  - `https://dormdost.com` — canonical host, **live**;
  - `https://www.dormdost.com` — 301 redirect to `dormdost.com`, **live**.
- Legacy Hosting origins: `https://myfirstapp-fa30f52b.web.app` and
  `https://myfirstapp-fa30f52b.firebaseapp.com` (same site, kept as fallback
  and in Storage CORS for existing web clients).
- Domain: `dormdost.com` bought from Cloudflare on 2026-12-28; nameservers
  `burt.ns.cloudflare.com` / `ariella.ns.cloudflare.com`. Firebase DNS
  ownership, Host routing and TLS certificate are **active** for both hosts,
  and Cloudflare Email Routing forwards `support@dormdost.com` to the owner's
  Gmail (tested).
- Checked-in canonical origin: `https://dormdost.com` (aligned in commit
  `916094f`; `storage.cors.json` also allows it and the policy was applied to
  the production bucket).
- Public pages live 2026-12-28: `/home/`, `/about/`, `/contact/`,
  `/pricing/`, `/refund-policy/`, `/sample-invoice/`, `/terms/`,
  `/privacy-policy/`, `robots.txt`, `sitemap.xml`, favicon/icons/manifest.
  The root `/` now serves the current DormDost Flutter web app (check the
  deployed `https://dormdost.com/version.json` for the exact version and build
  of the latest release; the forced update matches it), and Functions, rules
  and Hosting have been deployed for that release with the forced update
  active. **Use `https://dormdost.com/home/` as the website URL** for gateway
  submissions (static public landing + compliance pages; never an app route
  such as `/#/student/home`).

The checked-in canonical origin now points to the live, connected custom
domain. The original readiness plan and commands below are retained for
reference; `npm run domain:status` remains the source of truth.

## Implemented technical readiness

The web source contains:

- `web/robots.txt`, with private application routes disallowed and an
  absolute sitemap declaration;
- `web/sitemap.xml`, containing only the public landing, about, contact,
  pricing, refund policy, sample invoice, terms, and privacy URLs;
- `web/home/index.html`, a responsive, static public landing page with
  meaningful student and owner content, account links, and legal links;
- static Razorpay-readiness pages at `/about/`, `/contact/`, `/pricing/`,
  `/refund-policy/` and `/sample-invoice/`, linked from every public page;
- one self-referential canonical URL per public HTML page;
- Open Graph and Twitter metadata for the landing, app shell, and legal pages;
- `WebSite`, `Organization`, and `WebPage` structured data for the landing;
- a `noindex, follow` directive on the authenticated app shell, so it cannot
  compete with the public landing page;
- a language declaration and crawl directives on every public HTML page;
- cache headers for the crawler files in `firebase.json`;
- `test/web_seo_test.dart`, which keeps canonical URLs, sitemap entries,
  robots rules, and the Storage CORS allowlist consistent;
- `tools/verify_web_seo.mjs`, which verifies the actual Flutter web build
  output after `flutter build web --release`;
- HTML5 validation for every public HTML page;
- `tools/domain_cutover.mjs`, an idempotent helper that reports Firebase's
  exact DNS records, attaches the canonical domain and optional `www` redirect,
  and updates checked-in canonical URLs only after remote readiness checks;
- unit tests for the cutover helper's safety gates and idempotent behavior.

Validate the source and build output with:

```bash
flutter test test/web_seo_test.dart
npm run test:domain
npm run web:html:check
flutter build web --release
npm run web:seo:check
```

The authenticated student, owner, admin, room, chat, invoice, and notification
routes are intentionally excluded from crawling and from the sitemap. They are
not public marketing pages and may expose account-specific or authenticated
content after rendering.

## Domain assessment

Availability and DNS can change at any time. The registrar checkout page is
the final authority; the observations below are only a point-in-time
screening from 2026-12-27.

| Domain | Observation on 2026-12-27 | Decision needed |
|---|---|---|
| `dormdost.com` | Registry RDAP returned no registration. | **Selected canonical target.** Register through an ICANN-accredited registrar and complete registrant email verification. |
| `dormdost.in` | Registry RDAP returned no registration. | Optional India-focused alternative or defensive registration; requires .IN registrant KYC. |
| `dormdost.co.in` | Registry RDAP returned no registration. | Optional defensive registration; requires .IN registrant KYC. |

Selected target: **`dormdost.com`**. It is the most portable name for the
India-focused student market, works for email senders and app links, and has
matching `.in` / `.co.in` options if defensive registrations are wanted.
The owner must complete the registration and payment in a registrar account;
domain purchases cannot be completed safely by an automated tool.

## Custom-domain cutover checklist

### 1. Register `dormdost.com`

Register the selected domain through an ICANN-accredited registrar. The
checkout price is authoritative.

Examples of registrar search pages:

- Namecheap: <https://www.namecheap.com/domains/registration/results/?domain=dormdost.com>
- GoDaddy: <https://www.godaddy.com/domainsearch/find?domainToCheck=dormdost.com>
- Hostinger: <https://www.hostinger.com/domain-name-search?domain=dormdost.com>

During checkout:

1. use accurate registrant contact details and enable auto-renew;
2. complete the registrar's ICANN registrant email verification promptly;
   domains can be suspended if the verification link is ignored;
3. keep the registrar account secure and accessible for DNS changes.

Do not change nameservers or DNS records as part of the purchase. Firebase must
issue the exact records for this Hosting site first.

### 2. Confirm the canonical hostname

Use the apex (`https://dormdost.com`) as the canonical hostname. The
`www` hostname must redirect permanently to the apex.

### 3. Attach the domain to Firebase Hosting

The Firebase-side mapping for `dormdost.com` and `www.dormdost.com` can be
prepared before DNS is live. Inspect Firebase's current state without changing
anything:

```bash
npm run domain:status
```

Then attach the canonical domain and the permanent `www` redirect. The attach
operation is idempotent: running it again when the mappings already exist
makes no remote change.

```bash
npm run domain:attach -- \
  --confirm-domain=dormdost.com \
  --include-www
```

The helper attaches only the domain mappings. It does **not** change DNS,
apply Storage CORS, or deploy Hosting. It prints the exact records Firebase
requires, including any certificate-verification records requested for a DNS
challenge. The `SOURCE` column distinguishes Hosting routing records from
certificate records. Apply each row according to its `ACTION` value: `ADD`
means add the record, `REMOVE` means remove the conflicting record, and `NONE`
means no DNS change is required. A setup commonly includes:

1. a Firebase-provided TXT ownership record at the apex;
2. the Firebase-provided A/AAAA records for each hostname;
3. any additional record type Firebase explicitly requests for that hostname.

Use only the current records printed by Firebase; do not assume that every
hostname uses the same record type. Keep the Firebase ownership TXT record
permanently so Firebase can renew the managed certificate. Remove conflicting
A, CNAME, and AAAA records only when Firebase says it is safe to do so. DNS
propagation and managed certificate provisioning can take up to 24 hours.

If the CLI session lacks the required permission, use the Firebase console
instead: **Hosting → myfirstapp-fa30f52b → Add custom domain**. Use **Quick
Setup** for the new domain. Use **Advanced Setup** only if the domain becomes
an existing live site before the cutover.

Run `npm run domain:status` again while DNS propagates. Firebase provisions
and renews the TLS certificate automatically. The domain is ready only when
DNS ownership, host routing, and the TLS certificate all report active.

### 3.1 Prepare the platform for the new domain

Two platform allowlists must agree with the chosen domain before a Google
sign-in or a phone sign-in is attempted there:

- **Identity Platform authorized domains** — `dormdost.com` and
  `www.dormdost.com` are prepared in `tools/firebase_identity_config.mjs`
  besides `localhost`, `myfirstapp-fa30f52b.firebaseapp.com` and
  `myfirstapp-fa30f52b.web.app`. Without them a Google sign-in on the custom
  domain is refused with `auth/disallowed-domain`. Inspect with
  `node tools/firebase_identity_config.mjs`; apply the complete config with
  `node tools/firebase_identity_config.mjs --apply`.
- **reCAPTCHA Enterprise** — both web keys of the project must allow the new
  domains in addition to the Hosting origins, so browser App Check and the
  phone sign-in keep working after cutover. Update those allowlists in the
  Google Cloud console before the domain serves production traffic.

The Identity Platform config also carries **test phone numbers** so the phone
sign-in can be exercised without a SIM and without a fee. The numbers
`+16505550100` … `+16505550104` accept the code `123456`.

### 4. Align all checked-in public URLs

After Firebase reports the domain fully active, preview the local changes:

```bash
npm run domain:align -- --confirm-domain=dormdost.com
```

Review the listed files, then apply the same idempotent operation:

```bash
npm run domain:align -- \
  --confirm-domain=dormdost.com \
  --apply
```

The helper refuses to align anything until Firebase reports DNS ownership,
host routing, and TLS certificate as active. It updates the canonical origin
in:

- `web/index.html`
- `web/home/index.html`
- `web/about/index.html`
- `web/contact/index.html`
- `web/pricing/index.html`
- `web/refund-policy/index.html`
- `web/sample-invoice/index.html`
- `web/terms/index.html`
- `web/privacy-policy/index.html`
- `web/robots.txt`
- `web/sitemap.xml`
- `storage.cors.json` (the canonical origin must be allowed to read room
  photos)

It changes checked-in files only. It does not apply the production Storage
CORS policy or deploy Hosting. After the source is aligned, validate it with:

```bash
flutter test test/web_seo_test.dart
npm run test:domain
npm run web:html:check
```

Keep the Firebase-generated domain as a fallback only while the custom domain
is unavailable; do not publish conflicting canonicals.

### 5. Build and validate without cutting traffic over

```bash
flutter test test/web_seo_test.dart
npm run test:domain
npm run web:html:check
flutter build web --release
npm run web:seo:check
```

After separately approving the production Storage CORS change, check and then
apply the checked-in policy. The first command is read-only; the second
changes production bucket metadata:

```bash
npm run storage:cors:check
npm run storage:cors:apply
```

After an explicitly approved Hosting release, verify:

```bash
curl -I https://THE-CANONICAL-HOST/
curl -I https://THE-CANONICAL-HOST/robots.txt
curl -I https://THE-CANONICAL-HOST/sitemap.xml
curl -I https://THE-CANONICAL-HOST/home/
curl -I https://THE-CANONICAL-HOST/about/
curl -I https://THE-CANONICAL-HOST/contact/
curl -I https://THE-CANONICAL-HOST/pricing/
curl -I https://THE-CANONICAL-HOST/refund-policy/
curl -I https://THE-CANONICAL-HOST/sample-invoice/
curl -I https://THE-CANONICAL-HOST/terms/
curl -I https://THE-CANONICAL-HOST/privacy-policy/
```

The crawler files must return their real static content rather than the SPA
fallback. The canonical host must use a valid HTTPS certificate, and the
redirected hostname must not create a second crawlable copy of the site.

## Google Search Console setup

Use a **Domain property** for `dormdost.com`, not a URL-prefix property. A
Domain property covers the apex, `www`, and both HTTP and HTTPS variants.

1. Open Google Search Console with the Google account that owns or manages
   the domain.
2. Add a **Domain** property using `dormdost.com` only; do not include
   `www`, a protocol, or a path.
3. Copy the Search Console-provided `google-site-verification` TXT value into
   the domain's DNS settings. Keep that record permanently. This Search
   Console TXT record is separate from Firebase's domain-ownership TXT
   record; both may need to coexist.
4. Wait until the property is verified.
5. In **Sitemaps**, submit:
   `https://THE-CANONICAL-HOST/sitemap.xml`
6. Use **URL Inspection** on the public landing page (`/home/`) and the two
   legal URLs. Confirm that each URL is fetchable, has the expected canonical,
   and is allowed for indexing, then request indexing for the landing page.
7. Monitor **Pages** and **Sitemaps** for fetch, rendering, and canonical
   errors. A manual indexing request is a hint, not a guarantee, and may take
   days.

Search Console access is intentionally not automated: the Google account must
confirm ownership in the Search Console UI. The current Firebase CLI session
can manage the Firebase project, but that does not grant Search Console
property access.

## Authenticated app versus public search content

Google can render JavaScript, but DormDost's root is an authenticated Flutter
application shell. It therefore carries `noindex, follow`, and all private
application routes remain excluded from crawling and the sitemap.

Meaningful public search content is served separately at `/home/` as static,
responsive HTML. It does not require an account, has its own canonical and
structured data, and links to the terms and privacy pages. The authenticated
app shell remains available at `/` without competing with that landing page in
search results.

Do not represent authenticated listings or profiles as public pages unless
their content is intentionally public and rendered for crawlers.
