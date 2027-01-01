import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'package:dormdost/core/constants/enums.dart';
import 'package:dormdost/features/payments/presentation/widgets/platform_fee_sheet.dart';
import 'package:dormdost/firebase/functions/functions_service.dart';
import 'package:dormdost/firebase/payments/payment_repository.dart';
import 'package:dormdost/models/join_request_model.dart';
import 'package:dormdost/services/payment_service.dart';
import 'package:dormdost/services/razorpay_checkout_models.dart';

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

class _SequenceLauncher implements RazorpayCheckoutLauncher {
  _SequenceLauncher(this.outcomes);

  final List<Object> outcomes;
  int calls = 0;

  @override
  Future<RazorpayCheckoutResult> open(RazorpayCheckoutOptions options) async {
    final outcome =
        outcomes[calls < outcomes.length ? calls : outcomes.length - 1];
    calls += 1;
    if (outcome is RazorpayCheckoutResult) return outcome;
    throw outcome;
  }
}

class _FakePaymentRepository extends PaymentRepository {
  _FakePaymentRepository() : super(_FakeFunctionsService());

  int createCalls = 0;
  int verifyCalls = 0;
  RazorpayOrderSession session = _paidSession;
  RazorpayVerificationResult verification = const RazorpayVerificationResult(
    success: true,
    status: 'verified',
    bookingConfirmed: true,
    amount: 3600,
    currency: 'INR',
    invoiceId: 'INV-JRQ-1',
  );

  @override
  Future<RazorpayOrderSession> createRazorpayOrder({
    required String requestId,
  }) async {
    createCalls += 1;
    return session;
  }

  @override
  Future<RazorpayVerificationResult> verifyRazorpayPayment({
    required String requestId,
    required String orderId,
    required String paymentId,
    required String signature,
  }) async {
    verifyCalls += 1;
    return verification;
  }
}

JoinRequestModel _request() {
  final now = DateTime(2026, 12, 27);
  return JoinRequestModel(
    requestId: 'JRQ-1',
    roomId: 'room-1',
    studentId: 'student-1',
    ownerId: 'owner-1',
    status: JoinRequestStatus.studentConfirmed,
    createdAt: now,
    updatedAt: now,
    monthlyRentAtJoin: 12000,
    commissionPercentageAtJoin: 30,
  );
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
      expect(json['name'], 'DormDost');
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
        name: 'DormDost Booking',
        themeColor: '#FF0000',
      );
      final json = options.toJson();

      expect(json['name'], 'DormDost Booking');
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

  group('the Razorpay platform-fee sheet', () {
    Future<void> openSheet(
      WidgetTester tester,
      _FakePaymentRepository repository,
      _SequenceLauncher launcher,
    ) async {
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            paymentRepositoryProvider.overrideWithValue(repository),
            paymentServiceProvider.overrideWithValue(
              PaymentService(launcher: launcher),
            ),
          ],
          child: MaterialApp(
            home: Scaffold(body: PlatformFeeSheet(request: _request())),
          ),
        ),
      );
      await tester.pump();
      await tester.pump();
      await tester.pump();
    }

    testWidgets('opens Razorpay Checkout directly without any QR option', (
      tester,
    ) async {
      final repository = _FakePaymentRepository();
      final launcher = _SequenceLauncher(const [
        RazorpayCheckoutResult(
          paymentId: 'pay_XYZ789',
          orderId: 'order_ABC123',
          signature: 'sig',
        ),
      ]);

      await openSheet(tester, repository, launcher);

      expect(repository.createCalls, 1);
      expect(launcher.calls, 0, reason: 'Checkout must not open by itself');
      expect(find.textContaining('How it works'), findsOneWidget);
      expect(find.text('Scan QR'), findsNothing);
      expect(find.text('Checkout'), findsNothing);
      expect(find.textContaining('QR'), findsNothing);
      expect(find.text('Pay ₹3,600.00 securely'), findsOneWidget);

      await tester.tap(find.text('Pay ₹3,600.00 securely'));
      await tester.pumpAndSettle();

      expect(launcher.calls, 1);
      expect(repository.verifyCalls, 1);
      expect(find.text('Done'), findsOneWidget);
      expect(find.textContaining('Payment received'), findsOneWidget);
      expect(find.text('Invoice: INV-JRQ-1'), findsOneWidget);
    });

    testWidgets('keeps a retry button when the checkout is cancelled', (
      tester,
    ) async {
      final repository = _FakePaymentRepository();
      final launcher = _SequenceLauncher([
        const RazorpayCheckoutException(
          'payment_cancelled',
          'Payment was cancelled.',
        ),
        const RazorpayCheckoutResult(
          paymentId: 'pay_XYZ789',
          orderId: 'order_ABC123',
          signature: 'sig',
        ),
      ]);

      await openSheet(tester, repository, launcher);
      await tester.tap(find.text('Pay ₹3,600.00 securely'));
      await tester.pumpAndSettle();

      expect(launcher.calls, 1);
      expect(repository.verifyCalls, 0);
      expect(find.textContaining('Payment cancelled'), findsOneWidget);
      expect(find.text('Try payment again'), findsOneWidget);

      await tester.tap(find.text('Try payment again'));
      await tester.pumpAndSettle();

      expect(launcher.calls, 2);
      expect(repository.verifyCalls, 1);
      expect(find.text('Done'), findsOneWidget);
    });

    testWidgets('shows a refunded payment as refunded, not confirmed', (
      tester,
    ) async {
      final repository = _FakePaymentRepository()
        ..verification = const RazorpayVerificationResult(
          success: true,
          status: 'refund_pending',
          bookingConfirmed: false,
          amount: 3600,
          message:
              'This booking could not be confirmed. Your payment will be refunded.',
        );
      final launcher = _SequenceLauncher(const [
        RazorpayCheckoutResult(
          paymentId: 'pay_XYZ789',
          orderId: 'order_ABC123',
          signature: 'sig',
        ),
      ]);

      await openSheet(tester, repository, launcher);
      await tester.tap(find.text('Pay ₹3,600.00 securely'));
      await tester.pumpAndSettle();

      expect(find.textContaining('will be refunded'), findsOneWidget);
      expect(find.text('Close'), findsOneWidget);
      expect(find.text('Done'), findsNothing);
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
          'name': 'DormDost',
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
