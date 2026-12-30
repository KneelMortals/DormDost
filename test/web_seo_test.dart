import 'dart:convert';
import 'dart:io';

import 'package:dormdost/core/constants/app_constants.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('web pages use one canonical public origin', () async {
    final robots = await File('web/robots.txt').readAsString();
    final sitemapMatch = RegExp(
      r'^Sitemap:\s+(\S+)\s*$',
      multiLine: true,
    ).firstMatch(robots);
    expect(sitemapMatch, isNotNull);

    final sitemapUrl = Uri.parse(sitemapMatch!.group(1)!);
    expect(sitemapUrl.scheme, 'https');
    expect(sitemapUrl.path, '/sitemap.xml');
    final origin = sitemapUrl.origin;

    final index = await File('web/index.html').readAsString();
    expect(index, contains('<html lang="en">'));
    expect(index, contains('<link rel="canonical" href="$origin/">'));
    expect(index, contains('<meta property="og:url" content="$origin/">'));
    expect(index, contains('name="robots" content="noindex, follow'));

    final landing = await File('web/home/index.html').readAsString();
    expect(landing, contains('<link rel="canonical" href="$origin/home/">'));
    expect(
      landing,
      contains('<meta property="og:url" content="$origin/home/">'),
    );
    expect(landing, contains('name="robots" content="index, follow'));
    expect(landing, contains('<h1>Find your next student room'));
    expect(landing, contains('href="/terms/"'));
    expect(landing, contains('href="/privacy-policy/"'));
    expect(landing, contains('href="/about/"'));
    expect(landing, contains('href="/contact/"'));
    expect(landing, contains('href="/pricing/"'));
    expect(landing, contains('href="/refund-policy/"'));
    expect(landing, contains('href="/sample-invoice/"'));

    final landingStructuredDataMatch = RegExp(
      r'<script type="application/ld\+json">\s*([\s\S]*?)\s*</script>',
    ).firstMatch(landing);
    expect(landingStructuredDataMatch, isNotNull);
    final landingStructuredData =
        jsonDecode(landingStructuredDataMatch!.group(1)!)
            as Map<String, dynamic>;
    final graph = (landingStructuredData['@graph'] as List<dynamic>)
        .cast<Map<String, dynamic>>();
    expect(
      graph.map((entry) => entry['@type']),
      containsAll(['WebSite', 'Organization', 'WebPage']),
    );

    final structuredDataMatch = RegExp(
      r'<script type="application/ld\+json">\s*([\s\S]*?)\s*</script>',
    ).firstMatch(index);
    expect(structuredDataMatch, isNotNull);
    final structuredData =
        jsonDecode(structuredDataMatch!.group(1)!) as Map<String, dynamic>;
    expect(structuredData['@context'], 'https://schema.org');
    expect(structuredData['@type'], 'WebSite');
    expect(structuredData['url'], '$origin/');

    for (final pagePath in [
      '/terms/',
      '/privacy-policy/',
      '/about/',
      '/contact/',
      '/pricing/',
      '/refund-policy/',
      '/sample-invoice/',
    ]) {
      final page = await File('web${pagePath}index.html').readAsString();
      expect(
        page,
        contains('<link rel="canonical" href="$origin$pagePath">'),
        reason: '$pagePath canonical URL',
      );
      expect(
        page,
        contains('<meta property="og:url" content="$origin$pagePath">'),
        reason: '$pagePath Open Graph URL',
      );
      expect(page, contains('name="robots" content="index, follow"'));
    }
  });

  test('the sitemap contains only public canonical URLs', () async {
    final robots = await File('web/robots.txt').readAsString();
    final sitemapUrl = RegExp(
      r'^Sitemap:\s+(\S+)\s*$',
      multiLine: true,
    ).firstMatch(robots)!.group(1)!;
    final origin = Uri.parse(sitemapUrl).origin;

    final sitemap = await File('web/sitemap.xml').readAsString();
    final locations = RegExp(
      r'<loc>([^<]+)</loc>',
    ).allMatches(sitemap).map((match) => Uri.parse(match.group(1)!)).toList();

    expect(locations, hasLength(8));
    expect(locations.map((uri) => uri.path).toSet(), {
      '/home/',
      '/about/',
      '/contact/',
      '/pricing/',
      '/refund-policy/',
      '/sample-invoice/',
      '/terms/',
      '/privacy-policy/',
    });
    for (final location in locations) {
      expect(location.origin, origin);
      expect(location.fragment, isEmpty);
      expect(location.query, isEmpty);
      expect(
        location.path,
        isNot(startsWith('/student/')),
        reason: 'Authenticated student routes must not be advertised.',
      );
      expect(
        location.path,
        isNot(startsWith('/owner/')),
        reason: 'Authenticated owner routes must not be advertised.',
      );
      expect(
        location.path,
        isNot(startsWith('/admin/')),
        reason: 'Administrative routes must not be advertised.',
      );
    }
  });

  test('robots protects private application routes', () async {
    final robots = await File('web/robots.txt').readAsString();
    for (final path in [
      '/student/',
      '/owner/',
      '/admin/',
      '/room/',
      '/chat/',
      '/invoice/',
      '/notifications',
    ]) {
      expect(
        robots,
        contains('Disallow: $path'),
        reason: '$path must not be crawled.',
      );
    }
  });

  test('the canonical origin is allowed to load room photos', () async {
    final robots = await File('web/robots.txt').readAsString();
    final sitemapUrl = RegExp(
      r'^Sitemap:\s+(\S+)\s*$',
      multiLine: true,
    ).firstMatch(robots)!.group(1)!;
    final origin = Uri.parse(sitemapUrl).origin;

    final policy =
        jsonDecode(File('storage.cors.json').readAsStringSync())
            as List<dynamic>;
    final rule = policy.single as Map<String, dynamic>;
    final origins = (rule['origin'] as List<dynamic>).cast<String>();

    expect(origins, contains(origin));
  });

  test(
    'hosting sends baseline security headers and drops source maps',
    () async {
      final config =
          jsonDecode(File('firebase.json').readAsStringSync())
              as Map<String, dynamic>;
      final hosting = config['hosting'] as Map<String, dynamic>;
      final ignore = (hosting['ignore'] as List<dynamic>).cast<String>();
      expect(ignore, contains('**/*.map'));

      final headers = (hosting['headers'] as List<dynamic>)
          .cast<Map<String, dynamic>>();
      final global = headers.firstWhere((entry) => entry['source'] == '**');
      final byKey = <String, String>{
        for (final header
            in (global['headers'] as List<dynamic>)
                .cast<Map<String, dynamic>>())
          header['key'] as String: header['value'] as String,
      };
      expect(byKey['X-Content-Type-Options'], 'nosniff');
      expect(byKey['X-Frame-Options'], 'DENY');
      expect(
        byKey['Content-Security-Policy'],
        contains("frame-ancestors 'none'"),
      );
      expect(byKey['Referrer-Policy'], 'strict-origin-when-cross-origin');
      expect(byKey['Strict-Transport-Security'], contains('max-age='));
      expect(byKey['Permissions-Policy'], isNotEmpty);
    },
  );

  test('the Storage CORS policy has no local development origins', () async {
    final policy =
        jsonDecode(File('storage.cors.json').readAsStringSync())
            as List<dynamic>;
    for (final rule in policy.cast<Map<String, dynamic>>()) {
      for (final origin in (rule['origin'] as List<dynamic>).cast<String>()) {
        expect(origin, startsWith('https://'));
        expect(origin, isNot(contains('localhost')));
        expect(origin, isNot(contains('127.0.0.1')));
      }
    }
  });

  test('the in-app policy summaries match the published policies', () async {
    expect(
      AppConstants.privacyPolicyUrl,
      'https://dormdost.com/privacy-policy',
    );
    expect(AppConstants.termsOfServiceUrl, 'https://dormdost.com/terms');

    final privacy = AppConstants.privacyPolicyText;
    expect(privacy, contains('gender'));
    expect(privacy, contains('PIN'));
    expect(privacy, contains('messages'));
    expect(privacy, contains('never sold'));
    expect(privacy, contains('delete your account'));
    expect(privacy, contains('Razorpay'));
    expect(privacy, contains('dormdost.com/privacy-policy'));
    expect(privacy, contains(AppConstants.supportEmail));

    final terms = AppConstants.termsOfServiceText;
    expect(terms, contains('platform fee'));
    expect(terms, contains('Rent is settled directly'));
    expect(terms, contains('dormdost.com/terms'));

    final publishedPrivacy = await File(
      'web/privacy-policy/index.html',
    ).readAsString();
    expect(publishedPrivacy, contains('December 30, 2026'));
    expect(publishedPrivacy, contains('optional gender'));
    expect(publishedPrivacy, contains('PIN code'));
    expect(publishedPrivacy, contains('messages exchanged'));
    expect(publishedPrivacy, contains('Razorpay'));
    expect(publishedPrivacy, contains('retained'));
    expect(publishedPrivacy, contains('account deletion'));

    final publishedTerms = await File('web/terms/index.html').readAsString();
    expect(publishedTerms, contains('platform fee'));
    expect(publishedTerms, contains('Rent is settled directly'));
  });
}
