import 'dart:async';

/// Everything Razorpay Checkout needs to open an order created by the server.
///
/// The amount, currency and order id are decided by the server
/// (`createRazorpayOrder`); the client only passes them to Checkout. The key
/// id is the publishable Razorpay key id returned together with the order.
class RazorpayCheckoutOptions {
  final String keyId;
  final String orderId;
  final int amountPaise;
  final String currency;
  final String name;
  final String description;
  final String prefillName;
  final String prefillEmail;
  final String prefillContact;
  final Map<String, String> notes;
  final String themeColor;

  const RazorpayCheckoutOptions({
    required this.keyId,
    required this.orderId,
    required this.amountPaise,
    this.currency = 'INR',
    this.name = 'StayServe',
    this.description = '',
    this.prefillName = '',
    this.prefillEmail = '',
    this.prefillContact = '',
    this.notes = const {},
    this.themeColor = '#2563EB',
  });

  Map<String, dynamic> toJson() {
    final prefill = <String, dynamic>{};
    if (prefillName.trim().isNotEmpty) prefill['name'] = prefillName.trim();
    if (prefillEmail.trim().isNotEmpty) prefill['email'] = prefillEmail.trim();
    if (prefillContact.trim().isNotEmpty) {
      prefill['contact'] = prefillContact.trim();
    }
    return {
      'key': keyId,
      'order_id': orderId,
      'amount': amountPaise,
      'currency': currency,
      'name': name,
      'description': description,
      'prefill': prefill,
      'notes': notes,
      'theme': {'color': themeColor},
    };
  }
}

/// The signed payment returned by Razorpay Checkout.
///
/// These three values are sent to `verifyRazorpayPayment`, which checks the
/// signature and the payment with Razorpay before activating the booking.
class RazorpayCheckoutResult {
  final String paymentId;
  final String orderId;
  final String signature;

  const RazorpayCheckoutResult({
    required this.paymentId,
    required this.orderId,
    required this.signature,
  });
}

/// Raised when Razorpay Checkout could not complete.
class RazorpayCheckoutException implements Exception {
  /// A stable code: `payment_cancelled`, `payment_failed`,
  /// `network_error`, `invalid_options`, `checkout_unavailable`, ...
  final String code;

  /// A message which is safe to show to the user.
  final String message;

  const RazorpayCheckoutException(this.code, this.message);

  bool get isCancelled => code == 'payment_cancelled';

  @override
  String toString() => message;
}

/// The platform-specific Checkout implementation.
///
/// Android and iOS use `razorpay_flutter`; the web uses Razorpay Checkout.js
/// through the helper in `web/index.html`. Tests inject their own
/// implementation through [RazorpayCheckoutLauncher].
abstract interface class RazorpayCheckoutLauncher {
  Future<RazorpayCheckoutResult> open(RazorpayCheckoutOptions options);
}
