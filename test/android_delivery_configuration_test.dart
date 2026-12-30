import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

void main() {
  group('Android delivery configuration', () {
    test('delegates ABI splitting to Flutter and equalizes version codes', () {
      final buildFile = File('android/app/build.gradle.kts').readAsStringSync();

      expect(buildFile, isNot(contains('abiFilters.clear')));
      expect(buildFile, isNot(contains('isUniversalApk')));
      expect(
        RegExp(r'\bsplits\s*\{').hasMatch(buildFile),
        isFalse,
        reason: 'Flutter --split-per-abi must own the ABI split configuration.',
      );
      expect(buildFile, contains('versionCode = baseVersionCode'));
      expect(buildFile, contains('output.versionCode.set(baseVersionCode)'));
    });

    test('supports a protected release signing identity', () {
      final buildFile = File('android/app/build.gradle.kts').readAsStringSync();

      expect(buildFile, contains('DORMDOST_RELEASE_STORE_FILE'));
      expect(buildFile, contains('DORMDOST_RELEASE_STORE_PASSWORD'));
      expect(buildFile, contains('DORMDOST_RELEASE_KEY_ALIAS'));
      expect(buildFile, contains('DORMDOST_RELEASE_KEY_PASSWORD'));
      expect(buildFile, contains('signingConfigs.findByName("release")'));
    });

    test('rejects a partial release signing configuration', () {
      final buildFile = File('android/app/build.gradle.kts').readAsStringSync();

      expect(
        buildFile,
        contains(
          'configuredReleaseSigningNames.isNotEmpty() && !hasReleaseSigning',
        ),
      );
      expect(buildFile, contains('throw GradleException('));
      expect(buildFile, contains('Missing or blank:'));
      expect(buildFile, contains('debug signing fallback.'));
    });

    test('uses a repository-relative split APK in the build verifier', () {
      final verifier = File('tools/verify_build.mjs').readAsStringSync();

      expect(verifier, isNot(contains('/Users/')));
      expect(verifier, contains('fileURLToPath(import.meta.url)'));
      expect(verifier, contains('app-arm64-v8a-release.apk'));
      expect(verifier, contains('resolve(process.cwd(), process.argv[2])'));
    });

    test('uses matching Android Firebase package configuration', () {
      final buildFile = File('android/app/build.gradle.kts').readAsStringSync();
      final googleServices =
          jsonDecode(
                File('android/app/google-services.json').readAsStringSync(),
              )
              as Map<String, dynamic>;

      final applicationId = RegExp(
        r'applicationId\s*=\s*"([^"]+)"',
      ).firstMatch(buildFile)?.group(1);
      expect(applicationId, 'com.dormdost.dormdost');

      final clients = (googleServices['client'] as List<dynamic>)
          .cast<Map<String, dynamic>>();
      final matchingClients = clients.where((client) {
        final clientInfo = Map<String, dynamic>.from(
          client['client_info'] as Map<dynamic, dynamic>,
        );
        final androidClientInfo = Map<String, dynamic>.from(
          clientInfo['android_client_info'] as Map<dynamic, dynamic>,
        );
        return androidClientInfo['package_name'] == applicationId;
      }).toList();
      expect(matchingClients, hasLength(1));
      expect(clients, hasLength(1));

      final client = matchingClients.first;
      final oauthClients = (client['oauth_client'] as List<dynamic>)
          .cast<Map<String, dynamic>>();
      final matchingAndroidOauthClients = oauthClients.where((oauthClient) {
        if (oauthClient['client_type'] != 1) return false;
        final androidInfo = Map<String, dynamic>.from(
          oauthClient['android_info'] as Map<dynamic, dynamic>,
        );
        return androidInfo['package_name'] == applicationId;
      }).toList();
      expect(matchingAndroidOauthClients, isNotEmpty);
    });

    test('keeps API-gated launch theme attributes out of base resources', () {
      for (final path in [
        'android/app/src/main/res/values/styles.xml',
        'android/app/src/main/res/values-night/styles.xml',
      ]) {
        final styles = File(path).readAsStringSync();

        // Both attributes require API 27/29 while minSdk is 24, and
        // flutter_native_splash:create would put them back into these files.
        expect(
          styles,
          isNot(contains('<item name="android:forceDarkAllowed">')),
          reason: path,
        );
        expect(
          styles,
          isNot(
            contains('<item name="android:windowLayoutInDisplayCutoutMode">'),
          ),
          reason: path,
        );
      }

      final api27 = File(
        'android/app/src/main/res/values-v27/styles.xml',
      ).readAsStringSync();
      final nightApi27 = File(
        'android/app/src/main/res/values-night-v27/styles.xml',
      ).readAsStringSync();
      final api29 = File(
        'android/app/src/main/res/values-v29/styles.xml',
      ).readAsStringSync();
      final nightApi29 = File(
        'android/app/src/main/res/values-night-v29/styles.xml',
      ).readAsStringSync();

      expect(api27, contains('windowLayoutInDisplayCutoutMode'));
      expect(nightApi27, contains('windowLayoutInDisplayCutoutMode'));
      expect(api29, contains('forceDarkAllowed'));
      expect(nightApi29, contains('forceDarkAllowed'));
    });

    test('CI builds split APKs and runs both size checks', () {
      final workflow = File('.github/workflows/ci.yml').readAsStringSync();

      expect(workflow, contains('flutter build apk --release --split-per-abi'));
      expect(
        workflow,
        contains('dart run tools/check_android_bundle_size.dart'),
      );
      expect(workflow, contains('every distributable'));
    });

    test('excludes app data from Android backup and device transfer', () {
      final manifest = File(
        'android/app/src/main/AndroidManifest.xml',
      ).readAsStringSync();
      expect(manifest, contains('android:allowBackup="false"'));
      expect(
        manifest,
        contains('android:dataExtractionRules="@xml/data_extraction_rules"'),
      );

      final rules = File(
        'android/app/src/main/res/xml/data_extraction_rules.xml',
      ).readAsStringSync();
      expect(rules, contains('<data-extraction-rules>'));
      expect(rules, contains('<cloud-backup'));
      expect(rules, contains('<device-transfer>'));
      expect(rules, contains('<exclude domain="sharedpref" path="." />'));
      expect(rules, contains('<exclude domain="database" path="." />'));
    });
  });
}
