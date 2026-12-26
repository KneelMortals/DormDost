import 'package:flutter/foundation.dart' show visibleForTesting;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../firebase/payments/payment_repository.dart';
import 'razorpay_checkout_models.dart';
import 'razorpay_checkout_platform.dart';

final paymentServiceProvider = Provider<PaymentService>(
  (ref) => PaymentService(),
);

/// Opens Razorpay Checkout for a server-created payment order.
///
/// The server (`createRazorpayOrder`) owns the amount, the currency and the
/// Razorpay order id. This service only hands those values to the
/// platform-specific Checkout implementation:
///
///  * Android and iOS use the native `razorpay_flutter` plugin,
///  * the web uses Razorpay Checkout.js through `web/index.html`.
///
/// The result is the signed payment returned by Razorpay. It is **not** proof
/// of payment — `verifyRazorpayPayment` checks the signature and the payment
/// with Razorpay before the booking is confirmed.
class PaymentService {
  PaymentService({RazorpayCheckoutLauncher? launcher})
    : _launcher = launcher ?? RazorpayCheckoutPlatform();

  final RazorpayCheckoutLauncher _launcher;

  /// Opens Razorpay Checkout for [session].
  Future<RazorpayCheckoutResult> openCheckout(
    RazorpayOrderSession session,
  ) async {
    final options = buildOptions(session);
    return _launcher.open(options);
  }

  /// Builds the Checkout options from the server-created [session].
  @visibleForTesting
  RazorpayCheckoutOptions buildOptions(RazorpayOrderSession session) {
    if (session.keyId.isEmpty ||
        session.razorpayOrderId.isEmpty ||
        session.amountPaise <= 0) {
      throw const RazorpayCheckoutException(
        'invalid_options',
        'The payment session is incomplete. Please try again.',
      );
    }
    return RazorpayCheckoutOptions(
      keyId: session.keyId,
      orderId: session.razorpayOrderId,
      amountPaise: session.amountPaise,
      currency: session.currency,
      name: session.name.isNotEmpty ? session.name : 'StayServe',
      description: session.description,
      prefillName: session.prefillName,
      prefillEmail: session.prefillEmail,
      prefillContact: session.prefillContact,
      notes: session.notes,
    );
  }
}
