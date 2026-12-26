import 'package:flutter_test/flutter_test.dart';

import 'package:stayserve/core/constants/enums.dart';
import 'package:stayserve/core/utils/validators.dart';
import 'package:stayserve/firebase/payments/payment_repository.dart';
import 'package:stayserve/models/payment_model.dart';

void main() {
  group('the payment status', () {
    test('parses the Razorpay states', () {
      expect(PaymentStatusX.fromString('pending'), PaymentStatus.pending);
      expect(PaymentStatusX.fromString('verified'), PaymentStatus.verified);
      expect(PaymentStatusX.fromString('failed'), PaymentStatus.failed);
      expect(PaymentStatusX.fromString('refunded'), PaymentStatus.refunded);
    });

    test('keeps the legacy manual-UPI states readable', () {
      expect(PaymentStatusX.fromString('submitted'), PaymentStatus.submitted);
      expect(PaymentStatusX.fromString('rejected'), PaymentStatus.rejected);
      expect(PaymentStatus.submitted.isLegacy, isTrue);
      expect(PaymentStatus.rejected.isLegacy, isTrue);
      expect(PaymentStatus.verified.isLegacy, isFalse);
      expect(PaymentStatus.pending.isLegacy, isFalse);
    });

    test('maps the legacy admin_reviewed payment status to verified', () {
      expect(
        PaymentStatusX.fromString('admin_reviewed'),
        PaymentStatus.verified,
      );
    });

    test('an unknown status fails closed to pending, not paid', () {
      expect(PaymentStatusX.fromString('something_new'), PaymentStatus.pending);
    });

    test('has readable labels for every state', () {
      expect(PaymentStatus.pending.label, 'Payment pending');
      expect(PaymentStatus.verified.label, 'Paid');
      expect(PaymentStatus.failed.label, 'Payment failed');
      expect(PaymentStatus.refunded.label, 'Refunded');
      expect(PaymentStatus.submitted.label, 'Submitted (legacy)');
      expect(PaymentStatus.rejected.label, 'Rejected (legacy)');
    });

    test('the legacy admin_reviewed request status is shown as Confirmed', () {
      expect(JoinRequestStatus.adminReviewed.label, 'Confirmed');
    });
  });

  group('the payment model', () {
    test('reads a Razorpay payment with its order and payment ids', () {
      final payment = PaymentModel.fromJson({
        'requestId': 'JRQ-1',
        'studentId': 'student-1',
        'ownerId': 'owner-1',
        'roomId': 'room-1',
        'amount': 3600,
        'feePercentage': 30,
        'method': 'razorpay',
        'payer': 'owner',
        'currency': 'INR',
        'razorpayOrderId': 'order_ABC123',
        'razorpayPaymentId': 'pay_XYZ789',
        'providerMethod': 'upi',
        'status': 'verified',
        'submittedAt': '2026-01-01T10:00:00.000Z',
        'verifiedAt': '2026-01-01T10:01:00.000Z',
        'verifiedBy': 'razorpay',
        'paidAt': '2026-01-01T10:01:00.000Z',
      }, 'JRQ-1');

      expect(payment.method, 'razorpay');
      expect(payment.status, PaymentStatus.verified);
      expect(payment.isPaid, isTrue);
      expect(payment.isRefunded, isFalse);
      expect(payment.razorpayOrderId, 'order_ABC123');
      expect(payment.razorpayPaymentId, 'pay_XYZ789');
      expect(payment.providerMethod, 'upi');
      expect(payment.verifiedBy, 'razorpay');
      expect(payment.verifiedAt, isNotNull);
    });

    test('reads legacy manual payment documents defensively', () {
      final payment = PaymentModel.fromJson({
        'requestId': 'JRQ-LEGACY',
        'amount': 1500,
        'feePercentage': 30,
        'reference': 'UPI-REF-1',
        'method': 'upi',
        'payeeVpa': 'stayserve@upi',
        'status': 'submitted',
        'submittedAt': '2025-12-01T10:00:00.000Z',
        // Missing ids and malformed timestamp must not throw.
        'verifiedAt': 'not-a-date',
      }, 'JRQ-LEGACY');

      expect(payment.status, PaymentStatus.submitted);
      expect(payment.status.isLegacy, isTrue);
      expect(payment.isPaid, isFalse);
      expect(payment.reference, 'UPI-REF-1');
      expect(payment.payeeVpa, 'stayserve@upi');
      expect(payment.ownerId, '');
      expect(payment.razorpayOrderId, isNull);
      expect(payment.verifiedAt, isNull);
    });

    test('reads a refunded payment with its refund reason', () {
      final payment = PaymentModel.fromJson({
        'requestId': 'JRQ-REFUND',
        'amount': 3600,
        'method': 'razorpay',
        'status': 'refunded',
        'razorpayOrderId': 'order_ABC123',
        'razorpayPaymentId': 'pay_XYZ789',
        'refundId': 'rfnd_123',
        'refundStatus': 'processed',
        'refundReason': 'already_settled',
        'refundedAt': '2026-01-01T10:05:00.000Z',
      }, 'JRQ-REFUND');

      expect(payment.isRefunded, isTrue);
      expect(payment.isPaid, isFalse);
      expect(payment.refundId, 'rfnd_123');
      expect(payment.refundStatus, 'processed');
      expect(payment.refundReason, 'already_settled');
      expect(payment.refundedAt, isNotNull);
    });

    test('reads the last failed checkout attempt', () {
      final payment = PaymentModel.fromJson({
        'requestId': 'JRQ-FAILED',
        'amount': 3600,
        'status': 'failed',
        'razorpayOrderId': 'order_ABC123',
        'lastFailure': {
          'paymentId': 'pay_FAILED',
          'errorCode': 'BAD_REQUEST_ERROR',
          'errorDescription': 'Payment failed',
        },
      }, 'JRQ-FAILED');

      expect(payment.status, PaymentStatus.failed);
      expect(payment.isPaid, isFalse);
      expect(payment.lastFailure?['paymentId'], 'pay_FAILED');
      expect(payment.lastFailure?['errorCode'], 'BAD_REQUEST_ERROR');
    });

    test('a partial payment object does not crash the parser', () {
      final payment = PaymentModel.fromJson(const {}, 'JRQ-EMPTY');

      expect(payment.status, PaymentStatus.pending);
      expect(payment.amount, 0);
      expect(payment.currency, 'INR');
      expect(payment.submittedAt, isA<DateTime>());
    });

    test('recognises a waived fee', () {
      final waived = PaymentModel.fromJson({
        'method': 'waived',
        'feeWaived': true,
        'amount': 0,
        'status': 'verified',
      }, 'JRQ-WAIVED');

      expect(waived.isWaived, isTrue);
      expect(waived.isPaid, isTrue);
    });

    test('round-trips through toJson', () {
      final now = DateTime.utc(2026, 1, 1, 10);
      final payment = PaymentModel(
        paymentId: 'JRQ-1',
        requestId: 'JRQ-1',
        studentId: 'student-1',
        ownerId: 'owner-1',
        roomId: 'room-1',
        amount: 3600,
        feePercentage: 30,
        reference: '',
        method: 'razorpay',
        payer: 'student',
        payeeVpa: '',
        razorpayOrderId: 'order_ABC123',
        razorpayPaymentId: 'pay_XYZ789',
        status: PaymentStatus.verified,
        submittedAt: now,
        verifiedAt: now,
        verifiedBy: 'razorpay',
        paidAt: now,
      );

      final json = payment.toJson();
      final parsed = PaymentModel.fromJson({
        ...json,
        // Timestamps are Firestore Timestamps in toJson; re-read the
        // primitive fields with a fresh parser instead of Timestamp.
        'submittedAt': now.toIso8601String(),
        'verifiedAt': now.toIso8601String(),
        'paidAt': now.toIso8601String(),
      }, payment.paymentId);

      expect(json['method'], 'razorpay');
      expect(json['razorpayOrderId'], 'order_ABC123');
      expect(json['razorpayPaymentId'], 'pay_XYZ789');
      expect(json['verifiedBy'], 'razorpay');
      expect(json['status'], 'verified');
      expect(parsed.status, PaymentStatus.verified);
      expect(parsed.amount, 3600);
      expect(parsed.payer, 'student');
    });
  });

  group('the amount of a payment is written with exactly one rupee sign', () {
    test('the formatter itself already carries the symbol', () {
      // The bug was a second symbol in front of the formatted amount.
      final formatted = AppFormatters.formatCurrencyWithDecimals(500);
      expect(formatted, startsWith('₹'));
      expect('₹'.allMatches(formatted).length, 1);
      expect(formatted, contains('₹500.00'));
    });

    test('a Razorpay session formats fractional amounts with one symbol', () {
      final session = RazorpayOrderSession.fromData({
        'amount': 133.5,
        'feePercentage': 30,
        'youPay': true,
        'keyId': 'rzp_test_key',
        'razorpayOrderId': 'order_ABC123',
        'amountPaise': 13350,
      });
      final formatted = AppFormatters.formatCurrencyWithDecimals(
        session.amount,
      );

      expect('₹'.allMatches(formatted).length, 1);
      expect(formatted, contains('₹133.50'));
    });
  });
}
