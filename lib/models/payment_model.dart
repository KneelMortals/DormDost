import 'package:cloud_firestore/cloud_firestore.dart';

import '../core/constants/enums.dart';

String _stringOr(dynamic value, String fallback) {
  return value is String ? value : fallback;
}

String? _optionalString(dynamic value) {
  return value is String && value.isNotEmpty ? value : null;
}

double _doubleOr(dynamic value, double fallback) {
  return value is num ? value.toDouble() : fallback;
}

/// A platform-fee payment attached to a join request.
///
/// Payments are created and settled by the server through Razorpay. The app
/// never decides the amount or marks a payment as paid; it only opens the
/// Razorpay checkout for a server-created order and asks the server to
/// verify the signed result.
class PaymentModel {
  final String paymentId;
  final String requestId;
  final String studentId;
  final String ownerId;
  final String roomId;

  /// Amount that was charged, in rupees.
  final double amount;

  /// The platform-fee percentage the server charged the amount with.
  final double feePercentage;

  /// Legacy manual-UPI transaction reference (empty for Razorpay payments).
  final String reference;

  /// Payment instrument: `razorpay`, `waived`, or legacy `upi`.
  final String method;

  /// Who settled the fee — `owner` or `student`. Older payment documents
  /// did not store this field, so it may be empty.
  final String payer;

  /// Legacy UPI address the money was sent to (empty for Razorpay payments).
  final String payeeVpa;

  /// Currency of the payment, e.g. `INR`.
  final String currency;

  /// The Razorpay order the payment belongs to.
  final String? razorpayOrderId;

  /// The captured Razorpay payment id.
  final String? razorpayPaymentId;

  /// The payment method reported by Razorpay (upi, card, netbanking, …).
  final String? providerMethod;

  /// Whether the platform fee was waived (0 % commission).
  final bool feeWaived;

  final PaymentStatus status;

  /// When the payment record was first submitted / ordered.
  final DateTime submittedAt;
  final DateTime? verifiedAt;

  /// Who or what verified the payment: a legacy admin uid, `razorpay`,
  /// `razorpay_webhook` or `system`.
  final String? verifiedBy;

  /// Optional note left by a legacy reviewer.
  final String? note;

  final DateTime? paidAt;

  /// Refund details when a captured payment could not activate a booking.
  final String? refundId;
  final String? refundStatus;
  final String? refundReason;
  final DateTime? refundedAt;

  /// Last failed checkout attempt recorded from Razorpay.
  final Map<String, dynamic>? lastFailure;

  const PaymentModel({
    required this.paymentId,
    required this.requestId,
    required this.studentId,
    required this.ownerId,
    required this.roomId,
    required this.amount,
    required this.feePercentage,
    required this.reference,
    required this.method,
    this.payer = '',
    required this.payeeVpa,
    this.currency = 'INR',
    this.razorpayOrderId,
    this.razorpayPaymentId,
    this.providerMethod,
    this.feeWaived = false,
    required this.status,
    required this.submittedAt,
    this.verifiedAt,
    this.verifiedBy,
    this.note,
    this.paidAt,
    this.refundId,
    this.refundStatus,
    this.refundReason,
    this.refundedAt,
    this.lastFailure,
  });

  factory PaymentModel.fromJson(Map<String, dynamic> json, String paymentId) {
    final failure = json['lastFailure'];
    return PaymentModel(
      paymentId: paymentId,
      requestId: _stringOr(json['requestId'], ''),
      studentId: _stringOr(json['studentId'], ''),
      ownerId: _stringOr(json['ownerId'], ''),
      roomId: _stringOr(json['roomId'], ''),
      amount: _doubleOr(json['amount'], 0),
      feePercentage: _doubleOr(json['feePercentage'], 0),
      reference: _stringOr(json['reference'], ''),
      method: _stringOr(json['method'], ''),
      payer: _stringOr(json['payer'], ''),
      payeeVpa: _stringOr(json['payeeVpa'], ''),
      currency: _stringOr(json['currency'], 'INR'),
      razorpayOrderId: _optionalString(json['razorpayOrderId']),
      razorpayPaymentId: _optionalString(json['razorpayPaymentId']),
      providerMethod: _optionalString(json['providerMethod']),
      feeWaived: json['feeWaived'] == true,
      status: PaymentStatusX.fromString(
        json['status'] is String ? json['status'] as String : 'pending',
      ),
      submittedAt:
          _toDate(json['submittedAt']) ??
          _toDate(json['orderCreatedAt']) ??
          _toDate(json['createdAt']) ??
          _toDate(json['updatedAt']) ??
          _toDate(json['verifiedAt']) ??
          DateTime.now(),
      verifiedAt: _toDate(json['verifiedAt']),
      verifiedBy: _optionalString(json['verifiedBy']),
      note: _optionalString(json['note']),
      paidAt: _toDate(json['paidAt']),
      refundId: _optionalString(json['refundId']),
      refundStatus: _optionalString(json['refundStatus']),
      refundReason: _optionalString(json['refundReason']),
      refundedAt: _toDate(json['refundedAt']),
      lastFailure: failure is Map ? Map<String, dynamic>.from(failure) : null,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'requestId': requestId,
      'studentId': studentId,
      'ownerId': ownerId,
      'roomId': roomId,
      'amount': amount,
      'feePercentage': feePercentage,
      'reference': reference,
      'method': method,
      'payer': payer,
      'payeeVpa': payeeVpa,
      'currency': currency,
      'razorpayOrderId': razorpayOrderId,
      'razorpayPaymentId': razorpayPaymentId,
      'providerMethod': providerMethod,
      'feeWaived': feeWaived,
      'status': status.value,
      'submittedAt': Timestamp.fromDate(submittedAt),
      'verifiedAt': verifiedAt != null ? Timestamp.fromDate(verifiedAt!) : null,
      'verifiedBy': verifiedBy,
      'note': note,
      'paidAt': paidAt != null ? Timestamp.fromDate(paidAt!) : null,
      'refundId': refundId,
      'refundStatus': refundStatus,
      'refundReason': refundReason,
      'refundedAt': refundedAt != null ? Timestamp.fromDate(refundedAt!) : null,
      'lastFailure': lastFailure,
    };
  }

  /// Legacy rejected state of the removed manual UPI flow.
  bool get isRejected => status == PaymentStatus.rejected;

  /// A zero-percent booking stores `waived` as its method.
  bool get isWaived => method == 'waived' || reference == 'waived' || feeWaived;

  bool get isRefunded => status == PaymentStatus.refunded;

  bool get isPaid => status == PaymentStatus.verified;
}

/// Reads a Firestore timestamp defensively — a missing or malformed value
/// must never crash the payments list.
DateTime? _toDate(Object? value) {
  if (value is Timestamp) return value.toDate();
  if (value is DateTime) return value;
  if (value is String) return DateTime.tryParse(value);
  return null;
}
