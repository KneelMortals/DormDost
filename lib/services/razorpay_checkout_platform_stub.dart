import 'razorpay_checkout_models.dart';

/// Fallback for platforms which are not Android, iOS or the web.
class RazorpayCheckoutPlatform implements RazorpayCheckoutLauncher {
  @override
  Future<RazorpayCheckoutResult> open(RazorpayCheckoutOptions options) {
    throw const RazorpayCheckoutException(
      'checkout_unavailable',
      'Razorpay Checkout is not available on this platform.',
    );
  }
}
