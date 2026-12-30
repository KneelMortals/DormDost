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
    this.name = 'DormDost',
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

/// The answer of `createRazorpayPaymentLink` for a booking request.
///
/// The server first creates a direct UPI QR Code and returns its
/// `upi://pay?...` intent in [shortUrl] ([isDirectUpiQr]); scanning that QR
/// with any UPI app opens the pay screen directly for the agreed platform
/// fee. When Razorpay does not have QR Codes enabled it falls back to a
/// Payment Link page ([paymentMode] `payment_link`), which can be opened in
/// the browser or paid from any UPI app, card, net banking or wallet. The
/// server settles the booking automatically as soon as Razorpay reports the
/// payment as captured — there is no administrator verification step.
///
/// Like [RazorpayOrderSession], the response can also say that the fee is
/// waived, that the booking has already been paid, or that the other party
/// pays the fee.
class RazorpayPaymentLinkSession {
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
  final String paymentLinkId;
  final String shortUrl;

  /// `upi_qr` for a direct UPI QR code, or `payment_link` for a Razorpay
  /// Payment Link page.
  final String paymentMode;
  final String referenceId;
  final int amountPaise;
  final String name;
  final String description;
  final String expiresAt;

  const RazorpayPaymentLinkSession({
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
    this.paymentLinkId = '',
    this.shortUrl = '',
    this.paymentMode = 'payment_link',
    this.referenceId = '',
    this.amountPaise = 0,
    this.name = 'DormDost',
    this.description = '',
    this.expiresAt = '',
  });

  /// Whether the caller received a usable payment QR.
  bool get hasLink =>
      youPay &&
      !alreadySettled &&
      !feeWaived &&
      paymentLinkId.isNotEmpty &&
      shortUrl.isNotEmpty;

  /// Whether [shortUrl] is a direct `upi://pay?...` intent which can be
  /// rendered as a UPI QR instead of a Razorpay Payment Link page.
  bool get isDirectUpiQr =>
      paymentMode == 'upi_qr' ||
      shortUrl.trim().toLowerCase().startsWith('upi://pay?');

  /// The payee VPA of the direct UPI intent, when present.
  String get upiPayeeVpa {
    if (!isDirectUpiQr) return '';
    final parsed = Uri.tryParse(shortUrl.trim());
    return (parsed?.queryParameters['pa'] ?? '').trim();
  }

  /// The link expiry in local time, when the server returned a valid date.
  DateTime? get expiresAtDate {
    final parsed = DateTime.tryParse(expiresAt.trim());
    return parsed?.toLocal();
  }

  factory RazorpayPaymentLinkSession.fromData(Map<String, dynamic> data) {
    return RazorpayPaymentLinkSession(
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
      paymentLinkId: (data['paymentLinkId'] as String? ?? '').trim(),
      shortUrl: (data['shortUrl'] as String? ?? '').trim(),
      paymentMode: (data['paymentMode'] as String? ?? 'payment_link').trim(),
      referenceId: (data['referenceId'] as String? ?? '').trim(),
      amountPaise: (data['amountPaise'] as num?)?.toInt() ?? 0,
      name: (data['name'] as String? ?? '').trim(),
      description: (data['description'] as String? ?? '').trim(),
      expiresAt: (data['expiresAt'] as String? ?? '').trim(),
    );
  }
}

/// The answer of `checkRazorpayPaymentLink`.
///
/// [status] is `pending` while the QR code waits for the payment, `expired`
/// or `cancelled` when the link can no longer be paid, and `verified`,
/// `refunded` or `refund_pending` once the server has settled (or refunded)
/// the captured payment.
class RazorpayPaymentLinkStatus {
  final bool success;
  final String status;
  final String linkStatus;
  final bool bookingConfirmed;
  final bool alreadySettled;
  final double amount;
  final String currency;
  final String? invoiceId;
  final String? refundId;
  final String message;
  final String expiresAt;

  const RazorpayPaymentLinkStatus({
    required this.status,
    this.success = false,
    this.linkStatus = '',
    this.bookingConfirmed = false,
    this.alreadySettled = false,
    this.amount = 0,
    this.currency = 'INR',
    this.invoiceId,
    this.refundId,
    this.message = '',
    this.expiresAt = '',
  });

  bool get isPending => status == 'pending';
  bool get isExpired => status == 'expired';
  bool get isCancelled => status == 'cancelled';
  bool get isConfirmed => bookingConfirmed && status == 'verified';
  bool get isRefunded => status == 'refunded';
  bool get isRefundPending => status == 'refund_pending';
  bool get isRefund => isRefunded || isRefundPending;
  bool get isSettled => isConfirmed || isRefund;

  /// The same result shaped like a Checkout verification so the sheet can
  /// reuse its confirmation and refund views.
  RazorpayVerificationResult toVerification() {
    return RazorpayVerificationResult(
      success: success,
      status: status,
      bookingConfirmed: bookingConfirmed,
      alreadySettled: alreadySettled,
      amount: amount,
      currency: currency,
      invoiceId: invoiceId,
      refundId: refundId,
      message: message,
    );
  }

  factory RazorpayPaymentLinkStatus.fromData(Map<String, dynamic> data) {
    return RazorpayPaymentLinkStatus(
      success: data['success'] as bool? ?? false,
      status: (data['status'] as String? ?? '').trim(),
      linkStatus: (data['linkStatus'] as String? ?? '').trim(),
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
      expiresAt: (data['expiresAt'] as String? ?? '').trim(),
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

  /// Asks the server for a Razorpay Payment Link (shown as a QR code) for
  /// the given booking request.
  ///
  /// An open link is reused for the same booking; an expired or cancelled one
  /// is replaced. A waived booking is activated directly by this call.
  Future<RazorpayPaymentLinkSession> createRazorpayPaymentLink({
    required String requestId,
  }) async {
    final data = await _functions.callFunctionData(
      'createRazorpayPaymentLink',
      parameters: {'joinRequestId': requestId},
    );
    return RazorpayPaymentLinkSession.fromData(data);
  }

  /// Checks whether a Payment Link has been paid.
  ///
  /// The server settles the booking automatically the first time Razorpay
  /// reports the link as paid, so polling this until [isSettled] (or until
  /// [isExpired] / [isCancelled]) confirms the booking without any
  /// administrator step.
  Future<RazorpayPaymentLinkStatus> checkRazorpayPaymentLink({
    required String requestId,
    required String linkId,
  }) async {
    final data = await _functions.callFunctionData(
      'checkRazorpayPaymentLink',
      parameters: {'requestId': requestId, 'linkId': linkId},
    );
    return RazorpayPaymentLinkStatus.fromData(data);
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
