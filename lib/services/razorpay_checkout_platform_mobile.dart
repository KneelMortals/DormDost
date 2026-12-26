import 'dart:async';

import 'package:razorpay_flutter/razorpay_flutter.dart' as rzp;

import 'razorpay_checkout_models.dart';

/// Native Razorpay Checkout for Android and iOS.
///
/// Each call creates a fresh `Razorpay` instance, registers its three event
/// listeners, opens checkout and clears the listeners once the attempt has
/// finished. The result is the signed payment which the server verifies.
class RazorpayCheckoutPlatform implements RazorpayCheckoutLauncher {
  @override
  Future<RazorpayCheckoutResult> open(RazorpayCheckoutOptions options) {
    final completer = Completer<RazorpayCheckoutResult>();
    final razorpay = rzp.Razorpay();

    void cleanup() {
      try {
        razorpay.clear();
      } catch (_) {
        // Clearing listeners must never replace the payment result.
      }
    }

    void completeError(RazorpayCheckoutException error) {
      if (completer.isCompleted) return;
      cleanup();
      completer.completeError(error);
    }

    void completeSuccess(RazorpayCheckoutResult result) {
      if (completer.isCompleted) return;
      cleanup();
      completer.complete(result);
    }

    razorpay.on(rzp.Razorpay.EVENT_PAYMENT_SUCCESS, (dynamic event) {
      final response = event is rzp.PaymentSuccessResponse ? event : null;
      final paymentId = response?.paymentId ?? '';
      final orderId = response?.orderId ?? '';
      final signature = response?.signature ?? '';
      if (paymentId.isEmpty || orderId.isEmpty || signature.isEmpty) {
        completeError(
          const RazorpayCheckoutException(
            'invalid_response',
            'The payment response was incomplete. Please try again.',
          ),
        );
        return;
      }
      completeSuccess(
        RazorpayCheckoutResult(
          paymentId: paymentId,
          orderId: orderId,
          signature: signature,
        ),
      );
    });

    razorpay.on(rzp.Razorpay.EVENT_PAYMENT_ERROR, (dynamic event) {
      final response = event is rzp.PaymentFailureResponse ? event : null;
      final code = response?.code;
      final rawMessage = (response?.message ?? '').trim();
      String errorCode;
      String message;
      switch (code) {
        case rzp.Razorpay.PAYMENT_CANCELLED:
          errorCode = 'payment_cancelled';
          message = 'Payment was cancelled.';
        case rzp.Razorpay.NETWORK_ERROR:
          errorCode = 'network_error';
          message =
              'No internet connection. Please check your connection and try '
              'again.';
        case rzp.Razorpay.INVALID_OPTIONS:
          errorCode = 'invalid_options';
          message =
              'The payment could not be started because of a configuration '
              'problem. Please try again later.';
        case rzp.Razorpay.TLS_ERROR:
          errorCode = 'network_error';
          message =
              'A secure connection could not be established. Please try again.';
        case rzp.Razorpay.INCOMPATIBLE_PLUGIN:
          errorCode = 'checkout_unavailable';
          message =
              'The payment system could not be started on this device. Please '
              'update the app and try again.';
        default:
          errorCode = 'payment_failed';
          message = rawMessage.isNotEmpty
              ? rawMessage
              : 'The payment failed. Please try again.';
      }
      completeError(RazorpayCheckoutException(errorCode, message));
    });

    razorpay.on(rzp.Razorpay.EVENT_EXTERNAL_WALLET, (dynamic _) {
      // External wallets are not enabled for StayServe. Treat the event as a
      // failed attempt so the sheet never stays stuck waiting.
      completeError(
        const RazorpayCheckoutException(
          'payment_failed',
          'The payment could not be completed with that wallet. Please try '
              'another payment method.',
        ),
      );
    });

    try {
      razorpay.open(options.toJson());
    } catch (_) {
      completeError(
        const RazorpayCheckoutException(
          'checkout_unavailable',
          'Razorpay Checkout could not be opened. Please try again.',
        ),
      );
    }

    return completer.future;
  }
}
