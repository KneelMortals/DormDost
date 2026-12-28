import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('the web client uses the DormDost logo for branding', () async {
    final logo = await rootBundle.load('assets/images/logo.png');
    final logoBytes = logo.buffer.asUint8List();
    expect(logoBytes.length, greaterThan(1000));

    // The web HTML points at cache-busted DormDost filenames so Google and
    // browsers do not reuse the old StayServe images cached under Icon-*.png.
    final webIcon = await File('web/icons/dormdost-icon-512.png').readAsBytes();
    expect(webIcon, orderedEquals(logoBytes));

    final favicon = await File('web/favicon.png').readAsBytes();
    expect(favicon, isNotEmpty);
    expect(
      favicon.take(8),
      orderedEquals(const [137, 80, 78, 71, 13, 10, 26, 10]),
    );

    // /favicon.ico must be a real multi-size icon file. A missing file would
    // be rewritten to index.html by Firebase Hosting and search engines would
    // keep showing an old cached StayServe icon.
    final ico = await File('web/favicon.ico').readAsBytes();
    expect(ico.sublist(0, 4), orderedEquals(const [0, 0, 1, 0]));

    const pngMagic = [137, 80, 78, 71, 13, 10, 26, 10];
    for (final size in [48, 96, 144, 192]) {
      final icon = await File(
        'web/icons/dormdost-icon-$size.png',
      ).readAsBytes();
      expect(icon.sublist(0, 8), orderedEquals(pngMagic));
    }

    for (final page in [
      'web/index.html',
      'web/home/index.html',
      'web/about/index.html',
      'web/contact/index.html',
      'web/pricing/index.html',
      'web/privacy-policy/index.html',
      'web/refund-policy/index.html',
      'web/sample-invoice/index.html',
      'web/terms/index.html',
    ]) {
      final html = await File(page).readAsString();
      expect(html, contains('rel="icon" href="/favicon.ico"'), reason: page);
      expect(
        html,
        contains('href="/icons/dormdost-icon-192.png"'),
        reason: page,
      );
    }

    final index = await File('web/index.html').readAsString();
    expect(index, contains('id="dormdost-loader"'));
    expect(index, contains('src="icons/dormdost-icon-192.png"'));
    expect(index, contains('flutter-first-frame'));
    expect(index, contains('MutationObserver'));

    final splash = await File(
      'lib/features/auth/presentation/screens/splash_screen.dart',
    ).readAsString();
    expect(splash, contains("'assets/images/logo.png'"));
  });

  test(
    'the production Storage CORS policy allows the published web client',
    () {
      final policy =
          jsonDecode(File('storage.cors.json').readAsStringSync())
              as List<dynamic>;
      final rule = policy.single as Map<String, dynamic>;
      final origins = (rule['origin'] as List<dynamic>).cast<String>();
      final methods = (rule['method'] as List<dynamic>).cast<String>();

      expect(origins, contains('https://myfirstapp-fa30f52b.web.app'));
      expect(origins, contains('https://myfirstapp-fa30f52b.firebaseapp.com'));
      expect(methods, contains('GET'));
      expect(origins, isNot(contains('*')));
    },
  );
}
