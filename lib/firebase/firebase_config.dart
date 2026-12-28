import 'package:firebase_core/firebase_core.dart' show FirebaseOptions;
import 'package:flutter/foundation.dart'
    show defaultTargetPlatform, kIsWeb, TargetPlatform;

/// The Firebase configuration of the DormDost app.
///
/// The project (`myfirstapp-fa30f52b`) has registered DormDost apps on
/// Android, iOS and Web. Each platform has its own app id and API key, so the
/// options are picked per platform. Reusing one platform's app id on another platform
/// can make `Firebase.initializeApp` fail or leave browser authentication
/// unusable.
///
/// The iOS configuration additionally lives in
/// `ios/Runner/GoogleService-Info.plist`, which the Firebase SDK reads for
/// the things that are not covered by [FirebaseOptions] (the APNs token and
/// the background message handlers).
class DefaultFirebaseOptions {
  const DefaultFirebaseOptions._();

  static FirebaseOptions get currentPlatform =>
      optionsForPlatform(isWeb: kIsWeb, platform: defaultTargetPlatform);

  /// Selects the Firebase options for a platform.
  ///
  /// The explicit inputs keep platform selection testable on the Dart VM as
  /// well as in the browser-specific CI test.
  static FirebaseOptions optionsForPlatform({
    required bool isWeb,
    required TargetPlatform platform,
  }) {
    if (isWeb) {
      return web;
    }
    if (platform == TargetPlatform.iOS) {
      return ios;
    }
    return android;
  }

  static const FirebaseOptions android = FirebaseOptions(
    apiKey: 'AIzaSyDXm8VBnXgwKHajc-0GRwVHb5mk95agIUM',
    appId: '1:96035616668:android:ddc59d559d0bc64b88fa59',
    messagingSenderId: '96035616668',
    projectId: 'myfirstapp-fa30f52b',
    storageBucket: 'myfirstapp-fa30f52b.firebasestorage.app',
  );

  static const FirebaseOptions ios = FirebaseOptions(
    apiKey: 'AIzaSyD0T834EW7hL_kbvpLitImc2SF5OyKNzOQ',
    appId: '1:96035616668:ios:7db692a1f4daeb5888fa59',
    messagingSenderId: '96035616668',
    projectId: 'myfirstapp-fa30f52b',
    storageBucket: 'myfirstapp-fa30f52b.firebasestorage.app',
    iosBundleId: 'com.dormdost.dormdost',
  );

  static const FirebaseOptions web = FirebaseOptions(
    apiKey: 'AIzaSyDB_GhneMC3DcwRj52WAhTirNZvvy0yl7M',
    appId: '1:96035616668:web:21b41ac4b3224e4d88fa59',
    // The custom domain connected to Firebase Hosting serves /__/auth/handler
    // and makes the Google consent page show "continue to dormdost.com".
    authDomain: 'dormdost.com',
    messagingSenderId: '96035616668',
    projectId: 'myfirstapp-fa30f52b',
    storageBucket: 'myfirstapp-fa30f52b.firebasestorage.app',
    measurementId: 'G-SZ9WG9LBL5',
  );
}
