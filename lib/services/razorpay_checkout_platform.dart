// Selects the Razorpay Checkout implementation for the current platform.
//
// Android and iOS use the native `razorpay_flutter` plugin, the web uses
// Razorpay Checkout.js. Any other platform receives the stub which reports
// that Checkout is unavailable.
export 'razorpay_checkout_platform_stub.dart'
    if (dart.library.io) 'razorpay_checkout_platform_mobile.dart'
    if (dart.library.js_interop) 'razorpay_checkout_platform_web.dart';
