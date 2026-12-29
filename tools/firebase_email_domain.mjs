#!/usr/bin/env node

// Checks and applies the **custom email domain** of Firebase Authentication.
//
// By default the password-reset mail of Firebase Auth is sent from
// `noreply@<project>.firebaseapp.com` and its action link points at
// `https://<project>.firebaseapp.com/__/auth/action`. Applying the verified
// custom domain `dormdost.com` changes **both** the From field and the action
// links to `dormdost.com` (see Firebase docs: Use a custom domain for
// Authentication emails).
//
// Verification needs four DNS records at the DNS host of the domain
// (Cloudflare for dormdost.com):
//
//   TXT   @                     firebase=<project-id>
//   TXT   @                     v=spf1 ... include:_spf.firebasemail.com ~all
//   CNAME firebase1._domainkey  mail-<domain-with-dashes>.dkim1._domainkey.firebasemail.com
//   CNAME firebase2._domainkey  mail-<domain-with-dashes>.dkim2._domainkey.firebasemail.com
//
// A domain may only have one SPF record, so the Firebase include has to be
// merged into the existing SPF record. Cloudflare CNAME records must be
// "DNS only" (the orange proxy cloud off).
//
//   node tools/firebase_email_domain.mjs
//   node tools/firebase_email_domain.mjs --verify
//   node tools/firebase_email_domain.mjs --apply
//
// The Firebase Console button "Verify" maps to `--verify` and "Apply custom
// domain" maps to `--apply`. `--apply` is only useful after the DNS check
// passes and the verification state is COMPLETED.

import { Resolver } from 'node:dns/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const firebaseToolsAuth = require('firebase-tools/lib/auth');

export const PROJECT_ID =
  process.env.FIREBASE_PROJECT_ID ||
  process.env.GCLOUD_PROJECT ||
  'myfirstapp-fa30f52b';
export const DEFAULT_EMAIL_DOMAIN = 'dormdost.com';
const ADMIN_API = 'https://identitytoolkit.googleapis.com/admin/v2';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

/**
 * The DNS records Firebase Auth expects for a custom email domain.
 *
 * The DKIM target is derived from the domain: every dot becomes a dash and
 * the selector is used as the subdomain of `firebasemail.com`.
 */
export function emailDomainDnsRecords(domain, projectId = PROJECT_ID) {
  const normalized = String(domain).trim().toLowerCase().replace(/\.$/, '');
  const slug = normalized.replace(/\./g, '-');
  return [
    {
      type: 'TXT',
      host: '@',
      name: normalized,
      value: `firebase=${projectId}`,
      purpose: 'namespace ownership proof',
    },
    {
      type: 'TXT',
      host: '@',
      name: normalized,
      value: 'v=spf1 include:_spf.firebasemail.com ~all',
      purpose: 'Firebase mail servers in the SPF record (merge with existing SPF)',
    },
    {
      type: 'CNAME',
      host: 'firebase1._domainkey',
      name: `firebase1._domainkey.${normalized}`,
      value: `mail-${slug}.dkim1._domainkey.firebasemail.com`,
      purpose: 'DKIM selector 1',
    },
    {
      type: 'CNAME',
      host: 'firebase2._domainkey',
      name: `firebase2._domainkey.${normalized}`,
      value: `mail-${slug}.dkim2._domainkey.firebasemail.com`,
      purpose: 'DKIM selector 2',
    },
  ];
}

/** Whether a TXT record set contains the Firebase namespace proof. */
export function hasNamespaceTxt(txtRecords, projectId = PROJECT_ID) {
  const expected = `firebase=${projectId}`.toLowerCase();
  return txtRecords.some((record) =>
    record
      .join('')
      .trim()
      .toLowerCase()
      .includes(expected),
  );
}

/** Whether an SPF record includes the Firebase mail servers. */
export function spfIncludesFirebase(txtRecords) {
  return txtRecords.some((record) => {
    const value = record.join('').trim();
    return (
      value.toLowerCase().startsWith('v=spf1') &&
      value.toLowerCase().includes('include:_spf.firebasemail.com')
    );
  });
}

/** How many SPF records exist (only one is allowed by RFC 7208). */
export function countSpfRecords(txtRecords) {
  return txtRecords.filter((record) =>
    record.join('').trim().toLowerCase().startsWith('v=spf1'),
  ).length;
}

/** Compares DNS names without case or trailing dot differences. */
export function sameDnsName(actual, expected) {
  const normalize = (value) =>
    String(value || '')
      .trim()
      .toLowerCase()
      .replace(/\.$/, '');
  return normalize(actual) === normalize(expected);
}

async function accessToken() {
  const account = firebaseToolsAuth.getGlobalDefaultAccount();
  if (!account?.tokens?.refresh_token) {
    throw new Error('No Firebase CLI refresh token. Run firebase login first.');
  }
  const token = await firebaseToolsAuth.getAccessToken(
    account.tokens.refresh_token,
    [SCOPE],
  );
  if (!token?.access_token) {
    throw new Error('Could not refresh the Firebase CLI access token.');
  }
  return token.access_token;
}

async function request(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text };
    }
  }
  return { status: response.status, body };
}

async function readConfig(token) {
  const result = await request(`${ADMIN_API}/projects/${PROJECT_ID}/config`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (result.status !== 200) {
    throw new Error(
      `The Identity Platform config could not be read (HTTP ${result.status}): ` +
        JSON.stringify(result.body).slice(0, 300),
    );
  }
  return result.body;
}

async function verifyDomain(token, domain, action) {
  return request(`${ADMIN_API}/projects/${PROJECT_ID}/domain:verify`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Goog-User-Project': PROJECT_ID,
    },
    body: JSON.stringify({ domain, action }),
  });
}

async function checkLiveDns(domain, projectId) {
  const records = emailDomainDnsRecords(domain, projectId);
  // Query public resolvers directly. The macOS resolver cache can keep
  // serving the TXT set from before the records were added, which made a
  // correctly configured domain look incomplete.
  const resolver = new Resolver();
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  let txt = [];
  try {
    txt = await resolver.resolveTxt(domain);
  } catch (error) {
    console.log(`  TXT lookup failed: ${error.code || error.message}`);
  }

  const namespace = hasNamespaceTxt(txt, projectId);
  const spf = spfIncludesFirebase(txt);
  const spfCount = countSpfRecords(txt);
  console.log(`  TXT namespace (${records[0].value}): ${namespace ? 'present' : 'MISSING'}`);
  console.log(`  TXT SPF includes _spf.firebasemail.com: ${spf ? 'present' : 'MISSING'}`);
  if (spfCount > 1) {
    console.log(`  WARNING: ${spfCount} SPF records found; merge them into one record.`);
  }

  for (const record of records.filter((entry) => entry.type === 'CNAME')) {
    let values = [];
    try {
      values = await resolver.resolveCname(record.name);
    } catch (error) {
      if (error.code !== 'ENODATA' && error.code !== 'ENOTFOUND') {
        console.log(`  ${record.name} lookup failed: ${error.code || error.message}`);
      }
    }
    const found = values.some((value) => sameDnsName(value, record.value));
    console.log(
      `  CNAME ${record.name} -> ${record.value}: ${found ? 'present' : 'MISSING'}`,
    );
  }

  return { namespace, spf, spfCount };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const verify = args.has('--verify');
  const apply = args.has('--apply');
  const domainArg = process.argv
    .slice(2)
    .find((arg) => !arg.startsWith('--'));
  const token = await accessToken();
  const config = await readConfig(token);
  const sendEmail = config?.notification?.sendEmail ?? {};
  let dnsInfo = sendEmail.dnsInfo ?? {};
  let callbackUri = sendEmail.callbackUri || '';
  const domain = (
    domainArg ||
    dnsInfo.pendingCustomDomain ||
    dnsInfo.customDomain ||
    DEFAULT_EMAIL_DOMAIN
  )
    .trim()
    .toLowerCase();

  console.log(`--- the Authentication email domain of ${PROJECT_ID} ---`);
  console.log(`  custom domain applied: ${dnsInfo.customDomain || '(none)'}`);
  console.log(`  use custom domain: ${dnsInfo.useCustomDomain === true ? 'yes' : 'no'}`);
  console.log(`  pending domain: ${dnsInfo.pendingCustomDomain || '(none)'}`);
  console.log(`  verification state: ${dnsInfo.customDomainState || '(none)'}`);
  console.log(`  requested at: ${dnsInfo.domainVerificationRequestTime || '(none)'}`);
  console.log(`  password-reset callback: ${callbackUri || '(none)'}`);
  console.log(
    `  password-reset subject: ${sendEmail.resetPasswordTemplate?.subject || '(none)'}`,
  );
  console.log(
    `  sender local part: ${sendEmail.resetPasswordTemplate?.senderLocalPart || '(default)'}`,
  );

  console.log(`--- the DNS records for ${domain} ---`);
  for (const record of emailDomainDnsRecords(domain)) {
    console.log(
      `  ${record.type.padEnd(5)} ${record.host.padEnd(20)} ${record.value}`,
    );
    console.log(`        (${record.purpose})`);
  }
  console.log(
    '  Cloudflare: set both CNAME records to DNS only (orange cloud off). ' +
      'Keep only one SPF TXT record and add include:_spf.firebasemail.com to it.',
  );

  console.log(`--- live DNS for ${domain} ---`);
  const live = await checkLiveDns(domain, PROJECT_ID);

  if (verify) {
    console.log('--- domain:verify VERIFY ---');
    const result = await verifyDomain(token, domain, 'VERIFY');
    if (result.status !== 200) {
      throw new Error(
        `VERIFY failed (HTTP ${result.status}): ` +
          JSON.stringify(result.body).slice(0, 400),
      );
    }
    console.log(`  state: ${result.body?.verificationState || '(unknown)'}`);
    if (result.body?.verificationError) {
      console.log(`  error: ${result.body.verificationError}`);
    }
  }

  if (apply) {
    console.log('--- domain:verify APPLY ---');
    const result = await verifyDomain(token, domain, 'APPLY');
    if (result.status !== 200) {
      throw new Error(
        `APPLY failed (HTTP ${result.status}): ` +
          JSON.stringify(result.body).slice(0, 400),
      );
    }
    console.log(`  state: ${result.body?.verificationState || '(unknown)'}`);
    if (result.body?.verificationError) {
      console.log(`  error: ${result.body.verificationError}`);
    }

    const after = await readConfig(token);
    const afterEmail = after?.notification?.sendEmail ?? {};
    const afterDns = afterEmail.dnsInfo ?? {};
    dnsInfo = afterDns;
    callbackUri = afterEmail.callbackUri || '';
    console.log('--- after APPLY ---');
    console.log(`  custom domain applied: ${afterDns.customDomain || '(none)'}`);
    console.log(`  use custom domain: ${afterDns.useCustomDomain === true ? 'yes' : 'no'}`);
    console.log(`  pending domain: ${afterDns.pendingCustomDomain || '(none)'}`);
    console.log(`  verification state: ${afterDns.customDomainState || '(none)'}`);
    console.log(`  password-reset callback: ${afterEmail.callbackUri || '(none)'}`);
    if (
      afterDns.useCustomDomain !== true ||
      !sameDnsName(afterDns.customDomain, domain)
    ) {
      throw new Error(
        'The custom email domain is not applied yet. Add the DNS records and ' +
          'run --verify again once the domain is in COMPLETED state.',
      );
    }
  }

  const applied =
    dnsInfo.useCustomDomain === true && sameDnsName(dnsInfo.customDomain, domain);
  const ready = live.namespace && live.spf && live.spfCount === 1;
  if (!applied) {
    console.log(
      `PENDING  ${domain} is not applied yet (${dnsInfo.customDomainState || 'not started'}).`,
    );
    if (!ready) {
      console.log(
        'Add the DNS records above at Cloudflare, then run ' +
          '`npm run email:domain -- --verify` and, once COMPLETED, ' +
          '`npm run email:domain -- --apply`.',
      );
    }
    if (!verify && !apply) process.exitCode = 1;
  } else {
    console.log(`PASS  ${domain} is the Authentication email domain.`);
    if (!sameDnsName(callbackUri.replace(/^https?:\/\//, '').split('/')[0], domain)) {
      console.log(
        `  note: the config callbackUri is still ${callbackUri || '(empty)'}; ` +
          'confirm with a real password-reset email after the change propagates.',
      );
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(`ERROR  ${error.message}`);
    process.exitCode = 1;
  });
}
