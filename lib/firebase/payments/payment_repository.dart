import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../functions/functions_service.dart';

final paymentRepositoryProvider = Provider<PaymentRepository>((ref) {
  return PaymentRepository(ref.watch(functionsServiceProvider));
});

/// The answer of `createRazorpayOrder` for a booking request.
///
/// It describes one of four situations:
///
///  * the platform fee was **waived** (0 %) and the booking is already
///    confirmed (`feeWaived`),
///  * the fee was **already settled** for this booking (`alreadySettled`),
///  * the other party pays the fee (`youPay == false`), or
///  * **this caller** pays and receives a Razorpay order to open Checkout
///    with (`youPay == true`, `razorpayOrderId`, `keyId`, `amountPaise`).
class RazorpayOrderSession {
  final bool alreadySettled;
  final bool feeWaived;
  final bool youPay;
  final bool settled;
  final bool bookingConfirmed;
  final bool studentPays;
  final String payer;
  final double amount;
  final double feePercentage;
  final String currency;
  final String message;

  /// The publishable Razorpay key id.
  final String keyId;
  final String razorpayOrderId;
  final int amountPaise;
  final String name;
  final String description;
  final String prefillName;
  final String prefillEmail;
  final String prefillContact;
  final Map<String, String> notes;

  const RazorpayOrderSession({
    this.alreadySettled = false,
    this.feeWaived = false,
    this.youPay = false,
    this.settled = false,
    this.bookingConfirmed = false,
    this.studentPays = false,
    this.payer = '',
    this.amount = 0,
    this.feePercentage = 0,
    this.currency = 'INR',
    this.message = '',
    this.keyId = '',
    this.razorpayOrderId = '',
    this.amountPaise = 0,
    this.name = 'StayServe',
    this.description = '',
    this.prefillName = '',
    this.prefillEmail = '',
    this.prefillContact = '',
    this.notes = const {},
  });

  /// Whether the caller has to open Razorpay Checkout for this session.
  bool get requiresCheckout =>
      youPay &&
      !alreadySettled &&
      !feeWaived &&
      keyId.isNotEmpty &&
      razorpayOrderId.isNotEmpty &&
      amountPaise > 0;

  factory RazorpayOrderSession.fromData(Map<String, dynamic> data) {
    final prefillRaw = data['prefill'];
    final prefill = prefillRaw is Map
        ? Map<String, dynamic>.from(prefillRaw)
        : const <String, dynamic>{};
    final notesRaw = data['notes'];
    final notes = <String, String>{};
    if (notesRaw is Map) {
      for (final entry in notesRaw.entries) {
        if (entry.value != null) {
          notes[entry.key.toString()] = entry.value.toString();
        }
      }
    }
    return RazorpayOrderSession(
      alreadySettled: data['alreadySettled'] as bool? ?? false,
      feeWaived: data['feeWaived'] as bool? ?? false,
      youPay: data['youPay'] as bool? ?? false,
      settled: data['settled'] as bool? ?? false,
      bookingConfirmed: data['bookingConfirmed'] as bool? ?? false,
      studentPays: data['studentPays'] as bool? ?? false,
      payer: (data['payer'] as String? ?? '').trim(),
      amount: (data['amount'] as num?)?.toDouble() ?? 0,
      feePercentage: (data['feePercentage'] as num?)?.toDouble() ?? 0,
      currency: (data['currency'] as String? ?? 'INR').trim().toUpperCase(),
      message: (data['message'] as String? ?? '').trim(),
      keyId: (data['keyId'] as String? ?? '').trim(),
      razorpayOrderId: (data['razorpayOrderId'] as String? ?? '').trim(),
      amountPaise: (data['amountPaise'] as num?)?.toInt() ?? 0,
      name: (data['name'] as String? ?? '').trim(),
      description: (data['description'] as String? ?? '').trim(),
      prefillName: (prefill['name'] as String? ?? '').trim(),
      prefillEmail: (prefill['email'] as String? ?? '').trim(),
      prefillContact: (prefill['contact'] as String? ?? '').trim(),
      notes: notes,
    );
  }
}

/// The answer of `verifyRazorpayPayment`.
///
/// [status] is `verified` when the booking was confirmed, `refunded` or
/// `refund_pending` when the captured payment could not activate the booking
/// and is being refunded automatically.
class RazorpayVerificationResult {
  final bool success;
  final String status;
  final bool bookingConfirmed;
  final bool alreadySettled;
  final double amount;
  final String currency;
  final String? invoiceId;
  final String? refundId;
  final String message;

  const RazorpayVerificationResult({
    required this.success,
    required this.status,
    required this.bookingConfirmed,
    this.alreadySettled = false,
    this.amount = 0,
    this.currency = 'INR',
    this.invoiceId,
    this.refundId,
    this.message = '',
  });

  bool get isConfirmed => bookingConfirmed && status == 'verified';
  bool get isRefunded => status == 'refunded';
  bool get isRefundPending => status == 'refund_pending';
  bool get isRefund => status == 'refunded' || status == 'refund_pending';

  factory RazorpayVerificationResult.fromData(Map<String, dynamic> data) {
    return RazorpayVerificationResult(
      success: data['success'] as bool? ?? false,
      status: (data['status'] as String? ?? '').trim(),
      bookingConfirmed: data['bookingConfirmed'] as bool? ?? false,
      alreadySettled: data['alreadySettled'] as bool? ?? false,
      amount: (data['amount'] as num?)?.toDouble() ?? 0,
      currency: (data['currency'] as String? ?? 'INR').trim().toUpperCase(),
      invoiceId: (data['invoiceId'] as String? ?? '').trim().isEmpty
          ? null
          : (data['invoiceId'] as String).trim(),
      refundId: (data['refundId'] as String? ?? '').trim().isEmpty
          ? null
          : (data['refundId'] as String).trim(),
      message: (data['message'] as String? ?? '').trim(),
    );
  }
}

/// Data access for platform-fee payments.
///
/// Every money transition goes through a Cloud Function. The client can ask
/// the server to create a Razorpay order and report the signed result of
/// Razorpay Checkout, but it can never decide the amount or mark a payment as
/// paid by itself.
class PaymentRepository {
  final FunctionsService _functions;

  PaymentRepository(this._functions);

  /// Asks the server for a Razorpay order for the given booking request.
  ///
  /// The server computes the fee from the terms stored on the join request.
  /// A waived booking is activated directly by this call; a booking that is
  /// already settled returns [RazorpayOrderSession.alreadySettled].
  Future<RazorpayOrderSession> createRazorpayOrder({
    required String requestId,
  }) async {
    final data = await _functions.callFunctionData(
      'createRazorpayOrder',
      parameters: {'joinRequestId': requestId},
    );
    return RazorpayOrderSession.fromData(data);
  }

  /// Reports the Razorpay Checkout result so the server can verify the
  /// signature and the captured payment, then confirm the booking.
  Future<RazorpayVerificationResult> verifyRazorpayPayment({
    required String requestId,
    required String orderId,
    required String paymentId,
    required String signature,
  }) async {
    final data = await _functions.callFunctionData(
      'verifyRazorpayPayment',
      parameters: {
        'requestId': requestId,
        'razorpayOrderId': orderId,
        'razorpayPaymentId': paymentId,
        'razorpaySignature': signature,
      },
    );
    return RazorpayVerificationResult.fromData(data);
  }
}
