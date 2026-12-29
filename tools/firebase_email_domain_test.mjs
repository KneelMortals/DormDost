// Tests for the DNS records of the custom Firebase Auth email domain.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  countSpfRecords,
  emailDomainDnsRecords,
  hasNamespaceTxt,
  sameDnsName,
  spfIncludesFirebase,
} from './firebase_email_domain.mjs';

test('dormdost.com needs the namespace, merged SPF and two DKIM CNAMEs', () => {
  const records = emailDomainDnsRecords('dormdost.com', 'myfirstapp-fa30f52b');
  assert.deepEqual(
    records.map(({ type, host, value }) => ({ type, host, value })),
    [
      { type: 'TXT', host: '@', value: 'firebase=myfirstapp-fa30f52b' },
      {
        type: 'TXT',
        host: '@',
        value: 'v=spf1 include:_spf.firebasemail.com ~all',
      },
      {
        type: 'CNAME',
        host: 'firebase1._domainkey',
        value: 'mail-dormdost-com.dkim1._domainkey.firebasemail.com',
      },
      {
        type: 'CNAME',
        host: 'firebase2._domainkey',
        value: 'mail-dormdost-com.dkim2._domainkey.firebasemail.com',
      },
    ],
  );
});

test('the namespace lookup finds the Firebase TXT value among other records', () => {
  const txt = [
    ['v=spf1 include:_spf.mx.cloudflare.net ~all'],
    ['firebase=myfirstapp-fa30f52b'],
    ['hosting-site=myfirstapp-fa30f52b'],
  ];
  assert.equal(hasNamespaceTxt(txt, 'myfirstapp-fa30f52b'), true);
  assert.equal(hasNamespaceTxt(txt.slice(0, 1), 'myfirstapp-fa30f52b'), false);
});

test('the SPF check requires the Firebase include in an SPF record', () => {
  assert.equal(
    spfIncludesFirebase([
      ['v=spf1 include:_spf.firebasemail.com ~all'],
    ]),
    true,
  );
  assert.equal(
    spfIncludesFirebase([['v=spf1 include:_spf.mx.cloudflare.net ~all']]),
    false,
  );
  assert.equal(
    spfIncludesFirebase([['google-site-verification=abc']]),
    false,
  );
});

test('multiple SPF records are counted so they can be merged', () => {
  const txt = [
    ['v=spf1 include:_spf.mx.cloudflare.net ~all'],
    ['v=spf1 include:_spf.firebasemail.com ~all'],
  ];
  assert.equal(countSpfRecords(txt), 2);
});

test('DNS name comparison ignores case and the trailing dot', () => {
  assert.equal(
    sameDnsName(
      'MAIL-DORMDOST-COM.dkim1._domainkey.firebasemail.com.',
      'mail-dormdost-com.dkim1._domainkey.firebasemail.com',
    ),
    true,
  );
  assert.equal(
    sameDnsName('other.example.com', 'mail-dormdost-com.dkim1._domainkey.firebasemail.com'),
    false,
  );
});
