import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const outputDirectory = path.resolve(
  process.argv[2] ?? path.join('build', 'web'),
);
const failures = [];

function read(relativePath) {
  const absolutePath = path.join(outputDirectory, relativePath);
  if (!fs.existsSync(absolutePath)) {
    failures.push(`Missing build output: ${relativePath}`);
    return '';
  }
  return fs.readFileSync(absolutePath, 'utf8');
}

function requireText(content, expected, description) {
  if (!content.includes(expected)) {
    failures.push(`${description} does not contain ${expected}`);
  }
}

if (!fs.existsSync(outputDirectory)) {
  console.error(
    `Web output directory does not exist: ${outputDirectory}. ` +
      'Run `flutter build web --release` first.',
  );
  process.exit(1);
}

const robots = read('robots.txt');
const sitemap = read('sitemap.xml');
const index = read('index.html');
const landing = read(path.join('home', 'index.html'));
const terms = read(path.join('terms', 'index.html'));
const privacy = read(path.join('privacy-policy', 'index.html'));
const about = read(path.join('about', 'index.html'));
const contact = read(path.join('contact', 'index.html'));
const pricing = read(path.join('pricing', 'index.html'));
const refundPolicy = read(path.join('refund-policy', 'index.html'));
const sampleInvoice = read(path.join('sample-invoice', 'index.html'));

// Every public page must point at the DormDost favicon set. Search engines and
// browsers request /favicon.ico directly, so it has to be a real icon file and
// not fall through to the SPA's index.html rewrite.
for (const [file, content] of [
  ['index.html', index],
  ['home/index.html', landing],
  ['about/index.html', about],
  ['contact/index.html', contact],
  ['pricing/index.html', pricing],
  ['privacy-policy/index.html', privacy],
  ['refund-policy/index.html', refundPolicy],
  ['sample-invoice/index.html', sampleInvoice],
  ['terms/index.html', terms],
]) {
  requireText(
    content,
    'rel="icon" href="/favicon.ico"',
    `${file} favicon.ico link`,
  );
  requireText(
    content,
    'rel="icon" type="image/png" sizes="192x192" href="/icons/dormdost-icon-192.png"',
    `${file} 192px favicon link`,
  );
}
for (const asset of [
  'favicon.ico',
  'favicon.png',
  'icons/dormdost-icon-48.png',
  'icons/dormdost-icon-96.png',
  'icons/dormdost-icon-144.png',
  'icons/dormdost-icon-192.png',
  'icons/dormdost-icon-512.png',
  'icons/dormdost-icon-maskable-192.png',
  'icons/dormdost-icon-maskable-512.png',
]) {
  const absolute = path.join(outputDirectory, asset);
  if (!fs.existsSync(absolute)) {
    failures.push(`Missing build output: ${asset}`);
  }
}
const faviconIcoPath = path.join(outputDirectory, 'favicon.ico');
if (fs.existsSync(faviconIcoPath)) {
  const ico = fs.readFileSync(faviconIcoPath);
  if (ico.length < 4 || ico[0] !== 0 || ico[1] !== 0 || ico[2] !== 1 || ico[3] !== 0) {
    failures.push('favicon.ico is not a valid icon file');
  }
}

const sitemapMatch = robots.match(/^Sitemap:\s+(\S+)\s*$/m);
if (!sitemapMatch) {
  failures.push('robots.txt does not declare an absolute sitemap URL');
} else {
  const sitemapUrl = new URL(sitemapMatch[1]);
  if (sitemapUrl.protocol !== 'https:') {
    failures.push('The sitemap URL must use HTTPS');
  }
  if (sitemapUrl.pathname !== '/sitemap.xml') {
    failures.push('The sitemap URL must point to /sitemap.xml');
  }

  const origin = sitemapUrl.origin;
  requireText(
    index,
    `<link rel="canonical" href="${origin}/">`,
    'index.html canonical metadata',
  );
  requireText(
    index,
    `<meta property="og:url" content="${origin}/">`,
    'index.html Open Graph metadata',
  );
  requireText(
    index,
    'name="robots" content="noindex, follow',
    'index.html robots metadata',
  );
  requireText(
    landing,
    `<link rel="canonical" href="${origin}/home/">`,
    'home/index.html canonical metadata',
  );
  requireText(
    landing,
    `<meta property="og:url" content="${origin}/home/">`,
    'home/index.html Open Graph metadata',
  );
  requireText(
    landing,
    'name="robots" content="index, follow',
    'home/index.html robots metadata',
  );
  requireText(
    landing,
    'https://dormdost.com/icons/dormdost-icon-512.png',
    'home/index.html DormDost logo metadata',
  );
  const publicPages = [
    ['terms/index.html', '/terms/', terms],
    ['privacy-policy/index.html', '/privacy-policy/', privacy],
    ['about/index.html', '/about/', about],
    ['contact/index.html', '/contact/', contact],
    ['pricing/index.html', '/pricing/', pricing],
    ['refund-policy/index.html', '/refund-policy/', refundPolicy],
    ['sample-invoice/index.html', '/sample-invoice/', sampleInvoice],
  ];
  for (const [file, pagePath, content] of publicPages) {
    requireText(
      content,
      `<link rel="canonical" href="${origin}${pagePath}">`,
      `${file} canonical metadata`,
    );
    requireText(
      content,
      `<meta property="og:url" content="${origin}${pagePath}">`,
      `${file} Open Graph metadata`,
    );
    requireText(
      content,
      'name="robots" content="index, follow',
      `${file} robots metadata`,
    );
  }

  const locations = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(
    (match) => new URL(match[1]),
  );
  const expectedPaths = new Set([
    '/home/',
    '/about/',
    '/contact/',
    '/pricing/',
    '/refund-policy/',
    '/sample-invoice/',
    '/terms/',
    '/privacy-policy/',
  ]);
  if (locations.length !== expectedPaths.size) {
    failures.push(
      `sitemap.xml must contain ${expectedPaths.size} public URLs; found ${locations.length}`,
    );
  }
  const foundPaths = new Set();
  for (const location of locations) {
    if (location.origin !== origin) {
      failures.push(`Sitemap URL uses a different origin: ${location.href}`);
    }
    if (location.search) {
      failures.push(`Sitemap URL must not contain a query: ${location.href}`);
    }
    if (location.hash) {
      failures.push(`Sitemap URL must not contain a fragment: ${location.href}`);
    }
    if (!expectedPaths.has(location.pathname)) {
      failures.push(`Sitemap contains an unexpected URL: ${location.href}`);
    }
    if (foundPaths.has(location.pathname)) {
      failures.push(`Sitemap contains a duplicate URL: ${location.href}`);
    }
    foundPaths.add(location.pathname);
  }
  for (const expectedPath of expectedPaths) {
    if (!foundPaths.has(expectedPath)) {
      failures.push(`Sitemap is missing the public URL path ${expectedPath}`);
    }
  }
}

if (failures.length > 0) {
  console.error('Web SEO verification failed:');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

let baseUrl = process.argv[3];
if (baseUrl === 'auto') {
  baseUrl = undefined;
  for (let port = 5000; port <= 5020; port += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/robots.txt`);
      if ((await response.text()) === robots) {
        baseUrl = `http://127.0.0.1:${port}`;
        break;
      }
    } catch {
      // Another emulator instance (or no server) may occupy this port.
    }
  }
  if (!baseUrl) {
    failures.push('Could not locate the local Hosting emulator');
  }
}

if (baseUrl) {
  const requests = [
    {
      path: '/robots.txt',
      expectedContentType: /text\/plain/,
      expectedBody: robots,
    },
    {
      path: '/sitemap.xml',
      expectedContentType: /(application|text)\/xml/,
      expectedBody: sitemap,
    },
    {
      path: '/home/',
      expectedContentType: /text\/html/,
      expectedBody: landing,
    },
    ...[
      ['/terms/', terms],
      ['/privacy-policy/', privacy],
      ['/about/', about],
      ['/contact/', contact],
      ['/pricing/', pricing],
      ['/refund-policy/', refundPolicy],
      ['/sample-invoice/', sampleInvoice],
    ].map(([requestPath, expectedBody]) => ({
      path: requestPath,
      expectedContentType: /text\/html/,
      expectedBody,
    })),
  ];

  for (const request of requests) {
    const response = await fetch(new URL(request.path, baseUrl));
    const body = await response.text();
    if (!response.ok) {
      failures.push(`${request.path} returned HTTP ${response.status}`);
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!request.expectedContentType.test(contentType)) {
      failures.push(
        `${request.path} returned content type ${contentType || '(missing)'}`,
      );
    }
    if (body !== request.expectedBody) {
      failures.push(`${request.path} did not serve its static build file`);
    }
  }

  for (const requestPath of ['/robots.txt', '/sitemap.xml']) {
    const response = await fetch(new URL(requestPath, baseUrl));
    const cacheControl = response.headers.get('cache-control') ?? '';
    if (!cacheControl.includes('max-age=3600')) {
      failures.push(
        `${requestPath} is missing the configured one-hour cache header`,
      );
    }
  }

  const faviconResponse = await fetch(new URL('/favicon.ico', baseUrl));
  const faviconContentType = faviconResponse.headers.get('content-type') ?? '';
  const faviconBytes = Buffer.from(await faviconResponse.arrayBuffer());
  if (!faviconResponse.ok) {
    failures.push(`/favicon.ico returned HTTP ${faviconResponse.status}`);
  }
  if (/text\/html/.test(faviconContentType)) {
    failures.push('/favicon.ico is being rewritten to the SPA index.html');
  }
  if (
    faviconBytes.length < 4 ||
    faviconBytes[0] !== 0 ||
    faviconBytes[1] !== 0 ||
    faviconBytes[2] !== 1 ||
    faviconBytes[3] !== 0
  ) {
    failures.push('/favicon.ico did not serve a valid icon file');
  }
}

if (failures.length > 0) {
  console.error('Web SEO verification failed:');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log(
  `Web SEO verification passed for ${path.relative(process.cwd(), outputDirectory)}.`,
);
