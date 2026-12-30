import 'package:cloud_firestore/cloud_firestore.dart';
import '../../core/constants/enums.dart';
import '../../core/utils/commission.dart';

// Helper functions to parse enum strings (avoiding extension method issues)
JoinRequestStatus _parseJoinRequestStatus(String value) {
  // Accepts the enum name (`ownerConfirmed`) as well as the legacy
  // snake_case value (`owner_confirmed`) that older documents may contain.
  const legacyValues = {
    'student_confirmed': JoinRequestStatus.studentConfirmed,
    'owner_confirmed': JoinRequestStatus.ownerConfirmed,
    'admin_reviewed': JoinRequestStatus.adminReviewed,
  };

  return JoinRequestStatus.values.firstWhere(
    (e) => e.name == value,
    orElse: () => legacyValues[value] ?? JoinRequestStatus.pending,
  );
}

InvoiceStatus _parseInvoiceStatus(String value) {
  return InvoiceStatus.values.firstWhere(
    (e) => e.name == value,
    orElse: () => InvoiceStatus.pending,
  );
}

String _stringOr(dynamic value, String fallback) {
  return value is String ? value : fallback;
}

String? _optionalString(dynamic value) {
  return value is String ? value : null;
}

/// Returns the first non-empty string from the current and snapshot values.
///
/// An empty current display value must not hide a valid immutable request
/// snapshot. The server uses the same fallback order when it resolves names.
String _firstNonEmptyString(dynamic first, dynamic second) {
  for (final value in [first, second]) {
    if (value is String && value.trim().isNotEmpty) return value.trim();
  }
  return '';
}

double _doubleOr(dynamic value, double fallback) {
  return value is num ? value.toDouble() : fallback;
}

double? _optionalDouble(dynamic value) {
  return value is num ? value.toDouble() : null;
}

bool _boolOr(dynamic value, bool fallback) {
  return value is bool ? value : fallback;
}

class JoinRequestModel {
  final String requestId;
  final String roomId;
  final String studentId;
  final String ownerId;

  /// Server-resolved display names for the two booking participants.
  ///
  /// Older requests did not contain these fields, so they remain optional.
  /// The UI uses the request snapshot and then the participant uid as safe
  /// fallbacks while the server enriches the request.
  final String studentName;
  final String ownerName;

  /// The student's self-declared gender at request time, when available.
  ///
  /// Older requests do not contain this field; the owner screens also resolve
  /// the live, server-owned value through `getBookingInteractionDetails`.
  final String studentGender;

  /// The title of the room/listing which the request belongs to.
  final String roomTitle;

  final JoinRequestStatus status;
  final DateTime createdAt;
  final DateTime updatedAt;
  final DateTime? studentConfirmedAt;
  final DateTime? ownerConfirmedAt;
  final DateTime? adminReviewedAt;
  final DateTime? rejectedAt;
  final String? rejectionReason;

  /// When the server closed the request automatically, and why.
  ///
  /// [autoCloseReason] is `timeout` (platform fee unpaid for 24 hours after
  /// owner acceptance) or `roomTaken` (another student paid for the room).
  final DateTime? autoClosedAt;
  final String? autoCloseReason;

  /// Who cancelled the request (`student`, `owner` or `admin`), when, and
  /// the optional reason they gave. Only the server writes these fields.
  final DateTime? cancelledAt;
  final String? cancelledByRole;
  final String? cancellationReason;
  final double monthlyRentAtJoin;
  final double commissionPercentageAtJoin;
  final String? invoiceId;
  final bool advancePaid;
  final double? advanceAmount;
  final String? advancePaymentReference;
  final String? advancePaymentMethod;
  final String? advanceUpiTransactionId;
  final DateTime? advancePaidAt;

  /// State of the platform-fee payment for this request.
  ///
  /// `null` means no payment was started yet. Only the server changes this
  /// state; [PaymentStatus.verified] means a captured payment was received
  /// (or the fee was waived) and the booking is active.
  final PaymentStatus? advancePaymentStatus;

  /// Whether the platform has already taken its cut for this booking.
  ///
  /// The cut belongs to the **first** payment of a booking. Once it has
  /// been taken, every later payment goes straight from the student to the
  /// room owner — the platform does not take a percentage any more.
  ///
  /// Only the server writes this field.
  final bool platformCutTaken;

  /// Who settles the platform fee — `student` or `owner`.
  ///
  /// Only the server writes this field.
  final String platformFeePayer;

  JoinRequestModel({
    required this.requestId,
    required this.roomId,
    required this.studentId,
    required this.ownerId,
    this.studentName = '',
    this.ownerName = '',
    this.studentGender = '',
    this.roomTitle = '',
    required this.status,
    required this.createdAt,
    required this.updatedAt,
    this.studentConfirmedAt,
    this.ownerConfirmedAt,
    this.adminReviewedAt,
    this.rejectedAt,
    this.rejectionReason,
    this.autoClosedAt,
    this.autoCloseReason,
    this.cancelledAt,
    this.cancelledByRole,
    this.cancellationReason,
    required this.monthlyRentAtJoin,
    required this.commissionPercentageAtJoin,
    this.invoiceId,
    this.advancePaid = false,
    this.advanceAmount,
    this.advancePaymentReference,
    this.advancePaymentMethod,
    this.advanceUpiTransactionId,
    this.advancePaidAt,
    this.advancePaymentStatus,
    this.platformCutTaken = false,
    this.platformFeePayer = 'owner',
  });

  factory JoinRequestModel.fromJson(Map<String, dynamic> json) {
    return JoinRequestModel(
      requestId: _stringOr(json['requestId'], ''),
      roomId: _stringOr(json['roomId'], ''),
      studentId: _stringOr(json['studentId'], ''),
      ownerId: _stringOr(json['ownerId'], ''),
      studentName: _firstNonEmptyString(
        json['studentName'],
        json['studentNameAtRequest'],
      ),
      ownerName: _firstNonEmptyString(
        json['ownerName'],
        json['ownerNameAtRequest'],
      ),
      studentGender: _firstNonEmptyString(
        json['studentGender'],
        json['studentGenderAtRequest'],
      ),
      roomTitle: _firstNonEmptyString(
        json['roomTitle'],
        json['roomTitleAtRequest'],
      ),
      status: _parseJoinRequestStatus(
        json['status'] is String ? json['status'] as String : '',
      ),
      createdAt: _toDate(json['createdAt']),
      updatedAt: _toDate(json['updatedAt']),
      studentConfirmedAt: _toDateOrNull(json['studentConfirmedAt']),
      ownerConfirmedAt: _toDateOrNull(json['ownerConfirmedAt']),
      adminReviewedAt: _toDateOrNull(json['adminReviewedAt']),
      rejectedAt: _toDateOrNull(json['rejectedAt']),
      rejectionReason: _optionalString(json['rejectionReason']),
      autoClosedAt: _toDateOrNull(json['autoClosedAt']),
      autoCloseReason: _optionalString(json['autoCloseReason']),
      cancelledAt: _toDateOrNull(json['cancelledAt']),
      cancelledByRole: _optionalString(json['cancelledByRole']),
      cancellationReason: _optionalString(json['cancellationReason']),
      monthlyRentAtJoin: _doubleOr(json['monthlyRentAtJoin'], 0),
      commissionPercentageAtJoin: _doubleOr(
        json['commissionPercentageAtJoin'],
        0,
      ),
      invoiceId: _optionalString(json['invoiceId']),
      advancePaid: _boolOr(json['advancePaid'], false),
      advanceAmount: _optionalDouble(json['advanceAmount']),
      advancePaymentReference: _optionalString(json['advancePaymentReference']),
      advancePaymentMethod: _optionalString(json['advancePaymentMethod']),
      advanceUpiTransactionId: _optionalString(json['advanceUpiTransactionId']),
      advancePaidAt: _toDateOrNull(json['advancePaidAt']),
      advancePaymentStatus: json['advancePaymentStatus'] is String
          ? PaymentStatusX.fromString(json['advancePaymentStatus'] as String)
          : null,
      platformCutTaken: _boolOr(json['platformCutTaken'], false),
      platformFeePayer: _stringOr(json['platformFeePayer'], 'owner'),
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'requestId': requestId,
      'roomId': roomId,
      'studentId': studentId,
      'ownerId': ownerId,
      'studentName': studentName,
      'ownerName': ownerName,
      'studentGender': studentGender,
      'roomTitle': roomTitle,
      'status': status.value,
      'createdAt': Timestamp.fromDate(createdAt),
      'updatedAt': Timestamp.fromDate(updatedAt),
      'studentConfirmedAt': studentConfirmedAt != null
          ? Timestamp.fromDate(studentConfirmedAt!)
          : null,
      'ownerConfirmedAt': ownerConfirmedAt != null
          ? Timestamp.fromDate(ownerConfirmedAt!)
          : null,
      'adminReviewedAt': adminReviewedAt != null
          ? Timestamp.fromDate(adminReviewedAt!)
          : null,
      'rejectedAt': rejectedAt != null ? Timestamp.fromDate(rejectedAt!) : null,
      'rejectionReason': rejectionReason,
      'autoClosedAt': autoClosedAt != null
          ? Timestamp.fromDate(autoClosedAt!)
          : null,
      'autoCloseReason': autoCloseReason,
      'cancelledAt': cancelledAt != null
          ? Timestamp.fromDate(cancelledAt!)
          : null,
      'cancelledByRole': cancelledByRole,
      'cancellationReason': cancellationReason,
      'monthlyRentAtJoin': monthlyRentAtJoin,
      'commissionPercentageAtJoin': commissionPercentageAtJoin,
      'invoiceId': invoiceId,
      'advancePaid': advancePaid,
      'advanceAmount': advanceAmount,
      'advancePaymentReference': advancePaymentReference,
      'advancePaymentMethod': advancePaymentMethod,
      'advanceUpiTransactionId': advanceUpiTransactionId,
      'advancePaidAt': advancePaidAt != null
          ? Timestamp.fromDate(advancePaidAt!)
          : null,
      'advancePaymentStatus': advancePaymentStatus?.value,
      'platformCutTaken': platformCutTaken,
      'platformFeePayer': platformFeePayer,
    };
  }

  JoinRequestModel copyWith({
    String? requestId,
    String? roomId,
    String? studentId,
    String? ownerId,
    String? studentName,
    String? ownerName,
    String? studentGender,
    String? roomTitle,
    JoinRequestStatus? status,
    DateTime? createdAt,
    DateTime? updatedAt,
    DateTime? studentConfirmedAt,
    DateTime? ownerConfirmedAt,
    DateTime? adminReviewedAt,
    DateTime? rejectedAt,
    String? rejectionReason,
    DateTime? autoClosedAt,
    String? autoCloseReason,
    DateTime? cancelledAt,
    String? cancelledByRole,
    String? cancellationReason,
    double? monthlyRentAtJoin,
    double? commissionPercentageAtJoin,
    String? invoiceId,
    bool? advancePaid,
    double? advanceAmount,
    String? advancePaymentReference,
    String? advancePaymentMethod,
    String? advanceUpiTransactionId,
    DateTime? advancePaidAt,
    PaymentStatus? advancePaymentStatus,
    bool? platformCutTaken,
    String? platformFeePayer,
  }) {
    return JoinRequestModel(
      requestId: requestId ?? this.requestId,
      roomId: roomId ?? this.roomId,
      studentId: studentId ?? this.studentId,
      ownerId: ownerId ?? this.ownerId,
      studentName: studentName ?? this.studentName,
      ownerName: ownerName ?? this.ownerName,
      studentGender: studentGender ?? this.studentGender,
      roomTitle: roomTitle ?? this.roomTitle,
      status: status ?? this.status,
      createdAt: createdAt ?? this.createdAt,
      updatedAt: updatedAt ?? this.updatedAt,
      studentConfirmedAt: studentConfirmedAt ?? this.studentConfirmedAt,
      ownerConfirmedAt: ownerConfirmedAt ?? this.ownerConfirmedAt,
      adminReviewedAt: adminReviewedAt ?? this.adminReviewedAt,
      rejectedAt: rejectedAt ?? this.rejectedAt,
      rejectionReason: rejectionReason ?? this.rejectionReason,
      autoClosedAt: autoClosedAt ?? this.autoClosedAt,
      autoCloseReason: autoCloseReason ?? this.autoCloseReason,
      cancelledAt: cancelledAt ?? this.cancelledAt,
      cancelledByRole: cancelledByRole ?? this.cancelledByRole,
      cancellationReason: cancellationReason ?? this.cancellationReason,
      monthlyRentAtJoin: monthlyRentAtJoin ?? this.monthlyRentAtJoin,
      commissionPercentageAtJoin:
          commissionPercentageAtJoin ?? this.commissionPercentageAtJoin,
      invoiceId: invoiceId ?? this.invoiceId,
      advancePaid: advancePaid ?? this.advancePaid,
      advanceAmount: advanceAmount ?? this.advanceAmount,
      advancePaymentReference:
          advancePaymentReference ?? this.advancePaymentReference,
      advancePaymentMethod: advancePaymentMethod ?? this.advancePaymentMethod,
      advanceUpiTransactionId:
          advanceUpiTransactionId ?? this.advanceUpiTransactionId,
      advancePaidAt: advancePaidAt ?? this.advancePaidAt,
      advancePaymentStatus: advancePaymentStatus ?? this.advancePaymentStatus,
      platformCutTaken: platformCutTaken ?? this.platformCutTaken,
      platformFeePayer: platformFeePayer ?? this.platformFeePayer,
    );
  }

  bool get isPending => status == JoinRequestStatus.pending;
  bool get isAdminReviewed => status == JoinRequestStatus.adminReviewed;
  bool get isRejected => status == JoinRequestStatus.rejected;
  bool get isCancelled => status == JoinRequestStatus.cancelled;
  bool get isAutoClosed => status == JoinRequestStatus.autoClosed;

  /// Whether the cancellation carries an actor or a reason to display.
  bool get hasCancellationDetails =>
      (cancellationReason?.trim().isNotEmpty ?? false) ||
      (cancelledByRole?.trim().isNotEmpty ?? false);
  bool get isCompleted => isAdminReviewed;

  /// Whether the request is over — it was declined, cancelled or closed
  /// automatically by the server.
  bool get isClosed => isRejected || isCancelled || isAutoClosed;

  /// Whether the automatic closure happened because another student paid for
  /// the same room (as opposed to the 24-hour payment timeout).
  bool get autoClosedForRoomTaken =>
      isAutoClosed && autoCloseReason == 'roomTaken';

  /// Whether the **owner has accepted** this request.
  ///
  /// The owner accepts a request by moving it to `ownerConfirmed`. Paying
  /// the platform fee is the student's confirmation (`ownerConfirmed` →
  /// `adminReviewed`); older app versions wrote a separate legacy
  /// `studentConfirmed` state first. Acceptance alone is **not** a booking:
  /// the exact address and reviews stay locked until the booking is paid and
  /// active ([isActiveBooking]).
  bool get isOwnerAccepted =>
      status == JoinRequestStatus.ownerConfirmed ||
      status == JoinRequestStatus.studentConfirmed ||
      status == JoinRequestStatus.adminReviewed;

  /// Whether the platform fee has already been settled for this booking.
  ///
  /// This mirrors `paymentAlreadyMade` on the server: a legacy verified
  /// payment, a taken platform cut or a paid advance all count.
  bool get isPaymentSettled =>
      advancePaid ||
      platformCutTaken ||
      advancePaymentStatus == PaymentStatus.verified;

  /// Whether the booking is paid and active — the only state in which the
  /// student has joined the room and may see the exact address or write a
  /// review. Matches `ACTIVE_BOOKING_STATUSES` on the server.
  bool get isActiveBooking => status == JoinRequestStatus.adminReviewed;

  /// Whether the owner is the one who settles the platform fee.
  bool get isOwnerPayer => platformFeePayer == 'owner';

  /// Whether the owner accepted the request and the platform fee is still
  /// outstanding.
  ///
  /// The owner's acceptance creates the payment obligation. Both
  /// `ownerConfirmed` and the legacy `studentConfirmed` state are payable:
  /// paying **is** the student's confirmation, so there is no separate
  /// confirmation step any more. The server makes the same check (see
  /// `isAwaitingPaymentStatus` in `functions/src/bookingAccess.ts`).
  bool get isAwaitingPayment =>
      (status == JoinRequestStatus.ownerConfirmed ||
          status == JoinRequestStatus.studentConfirmed) &&
      !isPaymentSettled;

  /// When the 24-hour payment window ends.
  ///
  /// The window starts when the owner accepted the request
  /// (`ownerConfirmedAt`); a legacy document without that timestamp falls
  /// back to its creation time, exactly like the server.
  DateTime? get paymentDeadline {
    final anchor =
        ownerConfirmedAt ??
        (createdAt.millisecondsSinceEpoch > 0 ? createdAt : null);
    return anchor?.add(const Duration(hours: 24));
  }

  /// Whether the 24-hour payment window has already passed at [now].
  bool isPaymentOverdue(DateTime now) {
    final deadline = paymentDeadline;
    return deadline != null && !now.isBefore(deadline);
  }

  /// Whether the booking can still be walked away from.
  ///
  /// A booking may only be cancelled while **nothing was paid** for it —
  /// otherwise the platform would have to give the money back and the room
  /// would have to give the slot back.
  ///
  /// This is why the request can still be cancelled after the owner
  /// accepted it: the acceptance alone is not a payment.
  ///
  /// A **rejected** request is over as well — it was declined, so there is
  /// nothing left to cancel. The server makes the very same check.
  bool get canBeCancelled => !isAdminReviewed && !isClosed && !isPaymentSettled;

  /// Whether the **student** may still withdraw this request.
  ///
  /// The student may cancel while the request is pending or confirmed but not
  /// activated yet. Once the booking is `adminReviewed`, the student has
  /// joined the room and only the room owner or an administrator can end it
  /// by making the room available again.
  ///
  /// This is deliberately separate from [canBeCancelled]: that property is
  /// also used for owner-side cancellation before a payment is made.
  bool get canStudentCancel =>
      (status == JoinRequestStatus.pending ||
          status == JoinRequestStatus.ownerConfirmed ||
          status == JoinRequestStatus.studentConfirmed) &&
      !isPaymentSettled;

  /// Human-readable student gender for owner-facing cards.
  String get studentGenderLabel => formatUserGender(studentGender);

  /// The platform fee, rounded to the nearest rupee exactly like the server
  /// (`Math.round(rent * pct / 100)`).
  double get commissionAmount =>
      roundedCommissionAmount(monthlyRentAtJoin, commissionPercentageAtJoin);
}

class CommissionInvoiceModel {
  final String invoiceId;
  final String roomId;
  final String ownerId;
  final String tenantId;
  final String joinRequestId;
  final double monthlyRent;
  final double commissionPercentage;
  final double commissionAmount;
  final InvoiceStatus status;
  final DateTime createdAt;
  final DateTime updatedAt;
  final DateTime? paidAt;
  final String? paymentReference;
  final String? paymentMethod;
  final String? upiTransactionId;

  CommissionInvoiceModel({
    required this.invoiceId,
    required this.roomId,
    required this.ownerId,
    required this.tenantId,
    required this.joinRequestId,
    required this.monthlyRent,
    required this.commissionPercentage,
    required this.commissionAmount,
    required this.status,
    required this.createdAt,
    required this.updatedAt,
    this.paidAt,
    this.paymentReference,
    this.paymentMethod,
    this.upiTransactionId,
  });

  factory CommissionInvoiceModel.fromJson(Map<String, dynamic> json) {
    return CommissionInvoiceModel(
      invoiceId: _stringOr(json['invoiceId'], ''),
      roomId: _stringOr(json['roomId'], ''),
      ownerId: _stringOr(json['ownerId'], ''),
      tenantId: _stringOr(json['tenantId'], ''),
      joinRequestId: _stringOr(json['joinRequestId'], ''),
      monthlyRent: _doubleOr(json['monthlyRent'], 0),
      commissionPercentage: _doubleOr(json['commissionPercentage'], 0),
      commissionAmount: _doubleOr(json['commissionAmount'], 0),
      status: _parseInvoiceStatus(
        json['status'] is String ? json['status'] as String : '',
      ),
      createdAt: _toDate(json['createdAt']),
      updatedAt: _toDate(json['updatedAt']),
      paidAt: _toDateOrNull(json['paidAt']),
      paymentReference: _optionalString(json['paymentReference']),
      paymentMethod: _optionalString(json['paymentMethod']),
      upiTransactionId: _optionalString(json['upiTransactionId']),
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'invoiceId': invoiceId,
      'roomId': roomId,
      'ownerId': ownerId,
      'tenantId': tenantId,
      'joinRequestId': joinRequestId,
      'monthlyRent': monthlyRent,
      'commissionPercentage': commissionPercentage,
      'commissionAmount': commissionAmount,
      'status': status.value,
      'createdAt': Timestamp.fromDate(createdAt),
      'updatedAt': Timestamp.fromDate(updatedAt),
      'paidAt': paidAt != null ? Timestamp.fromDate(paidAt!) : null,
      'paymentReference': paymentReference,
      'paymentMethod': paymentMethod,
      'upiTransactionId': upiTransactionId,
    };
  }

  CommissionInvoiceModel copyWith({
    String? invoiceId,
    String? roomId,
    String? ownerId,
    String? tenantId,
    String? joinRequestId,
    double? monthlyRent,
    double? commissionPercentage,
    double? commissionAmount,
    InvoiceStatus? status,
    DateTime? createdAt,
    DateTime? updatedAt,
    DateTime? paidAt,
    String? paymentReference,
    String? paymentMethod,
    String? upiTransactionId,
  }) {
    return CommissionInvoiceModel(
      invoiceId: invoiceId ?? this.invoiceId,
      roomId: roomId ?? this.roomId,
      ownerId: ownerId ?? this.ownerId,
      tenantId: tenantId ?? this.tenantId,
      joinRequestId: joinRequestId ?? this.joinRequestId,
      monthlyRent: monthlyRent ?? this.monthlyRent,
      commissionPercentage: commissionPercentage ?? this.commissionPercentage,
      commissionAmount: commissionAmount ?? this.commissionAmount,
      status: status ?? this.status,
      createdAt: createdAt ?? this.createdAt,
      updatedAt: updatedAt ?? this.updatedAt,
      paidAt: paidAt ?? this.paidAt,
      paymentReference: paymentReference ?? this.paymentReference,
      paymentMethod: paymentMethod ?? this.paymentMethod,
      upiTransactionId: upiTransactionId ?? this.upiTransactionId,
    );
  }

  bool get isPending => status == InvoiceStatus.pending;
  bool get isPaid => status == InvoiceStatus.paid;
  bool get isCancelled => status == InvoiceStatus.cancelled;
}

/// Reads a Firestore timestamp (or ISO string) into a [DateTime] without
/// throwing when the field is missing or stored in a different format.
///
/// A single malformed document must never take a whole list down — the admin
/// screens used to show "Could not load" because of one bad row.
DateTime _toDate(dynamic value) {
  if (value is Timestamp) return value.toDate();
  if (value is DateTime) return value;
  if (value is String) {
    final parsed = DateTime.tryParse(value);
    if (parsed != null) return parsed;
  }
  return DateTime.fromMillisecondsSinceEpoch(0);
}

/// The nullable variant of [_toDate].
DateTime? _toDateOrNull(dynamic value) {
  if (value == null) return null;
  if (value is Timestamp) return value.toDate();
  if (value is DateTime) return value;
  if (value is String) return DateTime.tryParse(value);
  return null;
}
