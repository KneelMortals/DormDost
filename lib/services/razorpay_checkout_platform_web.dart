import 'dart:async';
import 'dart:convert';
import 'dart:js_interop';

import 'razorpay_checkout_models.dart';

@JS('StayServeRazorpay.open')
external void _openRazorpayCheckout(
  String optionsJson,
  JSFunction onSuccess,
  JSFunction onFailure,
);

/// Web implementation of Razorpay Checkout.
///
/// The helper `window.StayServeRazorpay` (defined in `web/index.html`) loads
/// Checkout.js on demand and opens the standard Razorpay modal. It calls the
/// Dart callbacks with JSON strings, which keeps the interop surface small.
class RazorpayCheckoutPlatform implements RazorpayCheckoutLauncher {
  @override
  Future<RazorpayCheckoutResult> open(RazorpayCheckoutOptions options) {
    final completer = Completer<RazorpayCheckoutResult>();

    void onSuccess(JSString payload) {
      if (completer.isCompleted) return;
      try {
        final decoded = jsonDecode(payload.toDart);
        final map = decoded is Map
            ? Map<String, dynamic>.from(decoded)
            : <String, dynamic>{};
        final paymentId = (map['razorpay_payment_id'] ?? '').toString();
        final orderId = (map['razorpay_order_id'] ?? '').toString();
        final signature = (map['razorpay_signature'] ?? '').toString();
        if (paymentId.isEmpty || orderId.isEmpty || signature.isEmpty) {
          completer.completeError(
            const RazorpayCheckoutException(
              'invalid_response',
              'The payment response was incomplete. Please try again.',
            ),
          );
          return;
        }
        completer.complete(
          RazorpayCheckoutResult(
            paymentId: paymentId,
            orderId: orderId,
            signature: signature,
          ),
        );
      } catch (_) {
        completer.completeError(
          const RazorpayCheckoutException(
            'invalid_response',
            'The payment response could not be read. Please try again.',
          ),
        );
      }
    }

    void onFailure(JSString payload) {
      if (completer.isCompleted) return;
      String code = 'payment_failed';
      String message = 'The payment failed. Please try again.';
      try {
        final decoded = jsonDecode(payload.toDart);
        if (decoded is Map) {
          final rawCode = decoded['code'];
          final rawMessage = decoded['message'];
          if (rawCode is String && rawCode.isNotEmpty) code = rawCode;
          if (rawMessage is String && rawMessage.trim().isNotEmpty) {
            message = rawMessage.trim();
          }
        }
      } catch (_) {
        // Keep the default message.
      }
      completer.completeError(RazorpayCheckoutException(code, message));
    }

    try {
      _openRazorpayCheckout(
        jsonEncode(options.toJson()),
        onSuccess.toJS,
        onFailure.toJS,
      );
    } catch (_) {
      completer.completeError(
        const RazorpayCheckoutException(
          'checkout_unavailable',
          'Razorpay Checkout could not be opened. Please try again.',
        ),
      );
    }

    return completer.future;
  }
}
