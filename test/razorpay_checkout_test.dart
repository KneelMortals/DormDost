import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:stayserve/firebase/functions/functions_service.dart';
import 'package:stayserve/firebase/payments/payment_repository.dart';
import 'package:stayserve/services/payment_service.dart';
import 'package:stayserve/services/razorpay_checkout_models.dart';

class _NeverFirebaseFunctions implements FirebaseFunctions {
  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw StateError('FirebaseFunctions is not available in the test');
}

class _FakeFunctionsService extends FunctionsService {
  _FakeFunctionsService() : super(_NeverFirebaseFunctions());

  String? lastFunction;
  Map<String, dynamic>? lastParameters;
  Map<String, dynamic> response = <String, dynamic>{};

  @override
  Future<Map<String, dynamic>> callFunctionData(
    String name, {
    Map<String, dynamic>? parameters,
  }) async {
    lastFunction = name;
    lastParameters = parameters;
    return response;
  }
}

class _RecordingLauncher implements RazorpayCheckoutLauncher {
  RazorpayCheckoutOptions? options;
  Object? error;
  RazorpayCheckoutResult result = const RazorpayCheckoutResult(
    paymentId: 'pay_XYZ789',
    orderId: 'order_ABC123',
    signature: 'sig',
  );

  @override
  Future<RazorpayCheckoutResult> open(RazorpayCheckoutOptions options) async {
    this.options = options;
    if (error != null) throw error!;
    return result;
  }
}

const _paidSession = RazorpayOrderSession(
  youPay: true,
  settled: false,
  bookingConfirmed: false,
  studentPays: true,
  payer: 'student',
  amount: 3600,
  feePercentage: 30,
  currency: 'INR',
  keyId: 'rzp_test_key',
  razorpayOrderId: 'order_ABC123',
  amountPaise: 360000,
  name: '',
  description: 'Platform fee for booking JRQ-1',
  prefillName: ' Student One ',
  prefillEmail: 'student@example.com',
  prefillContact: '+919876500000',
  notes: {'requestId': 'JRQ-1', 'payer': 'student'},
);

void main() {
  group('the Razorpay checkout options', () {
    test('serialize the server-created order exactly once', () {
      final options = PaymentService().buildOptions(_paidSession);
      final json = options.toJson();

      expect(json['key'], 'rzp_test_key');
      expect(json['order_id'], 'order_ABC123');
      expect(json['amount'], 360000);
      expect(json['currency'], 'INR');
      // An empty name falls back to the app name.
      expect(json['name'], 'StayServe');
      expect(json['description'], 'Platform fee for booking JRQ-1');
      expect(json['prefill'], {
        'name': 'Student One',
        'email': 'student@example.com',
        'contact': '+919876500000',
      });
      expect(json['notes'], {'requestId': 'JRQ-1', 'payer': 'student'});
      expect(json['theme'], {'color': '#2563EB'});
    });

    test('omit empty prefill fields', () {
      const options = RazorpayCheckoutOptions(
        keyId: 'rzp_test_key',
        orderId: 'order_ABC123',
        amountPaise: 360000,
        prefillEmail: 'student@example.com',
      );
      final prefill = options.toJson()['prefill'] as Map<String, dynamic>;

      expect(prefill.keys, ['email']);
      expect(prefill['email'], 'student@example.com');
    });

    test('use the given name and theme colour', () {
      const options = RazorpayCheckoutOptions(
        keyId: 'rzp_test_key',
        orderId: 'order_ABC123',
        amountPaise: 360000,
        name: 'StayServe Booking',
        themeColor: '#FF0000',
      );
      final json = options.toJson();

      expect(json['name'], 'StayServe Booking');
      expect(json['theme'], {'color': '#FF0000'});
      expect(json['description'], '');
    });
  });

  group('the payment service', () {
    test('builds options and delegates to the platform launcher', () async {
      final launcher = _RecordingLauncher();
      final service = PaymentService(launcher: launcher);

      final result = await service.openCheckout(_paidSession);

      expect(result.paymentId, 'pay_XYZ789');
      expect(launcher.options?.orderId, 'order_ABC123');
      expect(launcher.options?.amountPaise, 360000);
    });

    test('refuses an incomplete session before opening checkout', () {
      final launcher = _RecordingLauncher();
      final service = PaymentService(launcher: launcher);

      expect(
        () => service.buildOptions(
          const RazorpayOrderSession(
            youPay: true,
            razorpayOrderId: 'order_1',
            amountPaise: 100,
          ),
        ),
        throwsA(
          isA<RazorpayCheckoutException>().having(
            (e) => e.code,
            'code',
            'invalid_options',
          ),
        ),
      );
      expect(
        () => service.buildOptions(
          const RazorpayOrderSession(
            youPay: true,
            keyId: 'rzp_key',
            amountPaise: 100,
          ),
        ),
        throwsA(isA<RazorpayCheckoutException>()),
      );
      expect(
        () => service.buildOptions(
          const RazorpayOrderSession(
            youPay: true,
            keyId: 'rzp_key',
            razorpayOrderId: 'order_1',
          ),
        ),
        throwsA(isA<RazorpayCheckoutException>()),
      );
      expect(
        () => service.buildOptions(
          const RazorpayOrderSession(
            youPay: true,
            keyId: 'rzp_key',
            razorpayOrderId: 'order_1',
            amountPaise: 0,
          ),
        ),
        throwsA(isA<RazorpayCheckoutException>()),
      );
      expect(launcher.options, isNull);
    });

    test(
      'propagates a cancelled checkout as a payment_cancelled error',
      () async {
        final launcher = _RecordingLauncher()
          ..error = const RazorpayCheckoutException(
            'payment_cancelled',
            'Payment was cancelled.',
          );
        final service = PaymentService(launcher: launcher);

        await expectLater(
          service.openCheckout(_paidSession),
          throwsA(
            isA<RazorpayCheckoutException>()
                .having((e) => e.code, 'code', 'payment_cancelled')
                .having((e) => e.isCancelled, 'isCancelled', isTrue)
                .having((e) => e.message, 'message', 'Payment was cancelled.'),
          ),
        );
      },
    );

    test('propagates a failed checkout with its server-safe message', () async {
      final launcher = _RecordingLauncher()
        ..error = const RazorpayCheckoutException(
          'payment_failed',
          'The payment failed. Please try again.',
        );
      final service = PaymentService(launcher: launcher);

      await expectLater(
        service.openCheckout(_paidSession),
        throwsA(
          isA<RazorpayCheckoutException>()
              .having((e) => e.code, 'code', 'payment_failed')
              .having((e) => e.isCancelled, 'isCancelled', isFalse)
              .having(
                (e) => e.toString(),
                'toString',
                'The payment failed. Please try again.',
              ),
        ),
      );
    });
  });

  group('the Razorpay payment repository', () {
    test('creates an order with the request id', () async {
      final functions = _FakeFunctionsService()
        ..response = {
          'youPay': true,
          'studentPays': true,
          'payer': 'student',
          'amount': 3600.0,
          'feePercentage': 30.0,
          'currency': 'INR',
          'keyId': 'rzp_test_key',
          'razorpayOrderId': 'order_ABC123',
          'amountPaise': 360000,
          'name': 'StayServe',
          'description': 'Platform fee for booking JRQ-1',
          'prefill': {'name': 'Student One', 'contact': '+919876500000'},
          'notes': {'requestId': 'JRQ-1'},
        };
      final repository = PaymentRepository(functions);

      final session = await repository.createRazorpayOrder(requestId: 'JRQ-1');

      expect(functions.lastFunction, 'createRazorpayOrder');
      expect(functions.lastParameters, {'joinRequestId': 'JRQ-1'});
      expect(session.requiresCheckout, isTrue);
      expect(session.keyId, 'rzp_test_key');
      expect(session.razorpayOrderId, 'order_ABC123');
      expect(session.amountPaise, 360000);
      expect(session.prefillName, 'Student One');
    });

    test('reads a waived session as already confirmed', () async {
      final functions = _FakeFunctionsService()
        ..response = {
          'feeWaived': true,
          'bookingConfirmed': true,
          'settled': true,
          'youPay': false,
          'amount': 0,
        };
      final repository = PaymentRepository(functions);

      final session = await repository.createRazorpayOrder(
        requestId: 'JRQ-WAIVED',
      );

      expect(session.feeWaived, isTrue);
      expect(session.bookingConfirmed, isTrue);
      expect(session.requiresCheckout, isFalse);
      expect(session.amount, 0);
    });

    test('verifies the signed checkout result with the server', () async {
      final functions = _FakeFunctionsService()
        ..response = {
          'success': true,
          'status': 'verified',
          'bookingConfirmed': true,
          'alreadySettled': false,
          'amount': 3600.0,
          'currency': 'INR',
          'invoiceId': 'INV-JRQ-1',
        };
      final repository = PaymentRepository(functions);

      final result = await repository.verifyRazorpayPayment(
        requestId: 'JRQ-1',
        orderId: 'order_ABC123',
        paymentId: 'pay_XYZ789',
        signature: 'sig_123',
      );

      expect(functions.lastFunction, 'verifyRazorpayPayment');
      expect(functions.lastParameters, {
        'requestId': 'JRQ-1',
        'razorpayOrderId': 'order_ABC123',
        'razorpayPaymentId': 'pay_XYZ789',
        'razorpaySignature': 'sig_123',
      });
      expect(result.isConfirmed, isTrue);
      expect(result.bookingConfirmed, isTrue);
      expect(result.invoiceId, 'INV-JRQ-1');
    });

    test('reads a refunded verification result', () async {
      final functions = _FakeFunctionsService()
        ..response = {
          'success': true,
          'status': 'refund_pending',
          'bookingConfirmed': false,
          'refundId': null,
          'message': 'The payment is being refunded.',
        };
      final repository = PaymentRepository(functions);

      final result = await repository.verifyRazorpayPayment(
        requestId: 'JRQ-1',
        orderId: 'order_ABC123',
        paymentId: 'pay_XYZ789',
        signature: 'sig_123',
      );

      expect(result.isConfirmed, isFalse);
      expect(result.isRefundPending, isTrue);
      expect(result.isRefund, isTrue);
      expect(result.refundId, isNull);
    });
  });

  group('the Razorpay order session', () {
    test('parses prefill and notes defensively', () {
      final session = RazorpayOrderSession.fromData({
        'prefill': 'not-a-map',
        'notes': {'requestId': 'JRQ-1', 'count': 2, 'ignored': null},
        'currency': 'inr',
        'payer': ' owner ',
      });

      expect(session.prefillName, '');
      expect(session.notes, {'requestId': 'JRQ-1', 'count': '2'});
      expect(session.currency, 'INR');
      expect(session.payer, 'owner');
      expect(session.requiresCheckout, isFalse);
    });

    test(
      'requiresCheckout is false for a waived or settled or non-paying session',
      () {
        const base = {
          'youPay': true,
          'keyId': 'rzp_test_key',
          'razorpayOrderId': 'order_ABC123',
          'amountPaise': 360000,
        };
        expect(RazorpayOrderSession.fromData(base).requiresCheckout, isTrue);
        expect(
          RazorpayOrderSession.fromData({
            ...base,
            'feeWaived': true,
          }).requiresCheckout,
          isFalse,
        );
        expect(
          RazorpayOrderSession.fromData({
            ...base,
            'alreadySettled': true,
          }).requiresCheckout,
          isFalse,
        );
        expect(
          RazorpayOrderSession.fromData({
            ...base,
            'youPay': false,
          }).requiresCheckout,
          isFalse,
        );
      },
    );
  });
}
