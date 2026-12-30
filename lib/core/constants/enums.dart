enum UserRole { student, owner, admin }

extension UserRoleX on UserRole {
  String get value => name;
  String get displayName => switch (this) {
    UserRole.student => 'Student',
    UserRole.owner => 'Owner',
    UserRole.admin => 'Admin',
  };
  static UserRole fromString(String value) => UserRole.values.firstWhere(
    (e) => e.name == value,
    orElse: () => UserRole.student,
  );
}

/// The gender a person may add to their own profile.
///
/// A room owner sees the gender of the student together with a booking
/// request (never the student's contact details), so the owner can match the
/// request against the preference of the room.
enum UserGender { male, female, other }

extension UserGenderX on UserGender {
  String get value => name;
  String get label => switch (this) {
    UserGender.male => 'Male',
    UserGender.female => 'Female',
    UserGender.other => 'Other',
  };
}

/// Parses a stored profile/request gender.
///
/// Unknown, missing or malformed values are treated as "not specified" so a
/// bad document can never take a booking request list down.
UserGender? parseUserGender(String? value) {
  final normalized = value?.trim().toLowerCase() ?? '';
  for (final gender in UserGender.values) {
    if (gender.name == normalized) return gender;
  }
  return null;
}

/// Human-readable label for a stored gender value.
String formatUserGender(String? value) =>
    parseUserGender(value)?.label ?? 'Not specified';

enum RoomType { single, double, triple, shared }

enum FurnishingType { unfurnished, semi, fully }

enum GenderPreference { male, female, any }

/// The publication state of a room listing.
///
/// A [RoomStatus.draft] listing is an **unfinished** listing. It lives in
/// the owner-only `roomDrafts` collection and is never offered to a student.
/// The server moves it into the public `rooms` collection once it is
/// complete.
enum RoomStatus { available, occupied, inactive, draft }

enum JoinRequestStatus {
  pending,
  ownerConfirmed,
  studentConfirmed,
  adminReviewed,
  rejected,
  cancelled,

  /// Closed by the server after the owner accepted the request — either
  /// because the platform fee was not paid within 24 hours, or because
  /// another student paid for the same room first.
  autoClosed,
}

enum InvoiceStatus { pending, paid, overdue, cancelled }

/// Lifecycle of a platform-fee payment.
///
/// Only the server changes this state. A Razorpay payment starts as [pending],
/// becomes [verified] when Razorpay captures it (which also activates the
/// booking), may be marked [failed] after an unsuccessful attempt, and becomes
/// [refunded] when a captured payment could not be applied to a booking.
///
/// [submitted] and [rejected] are legacy states of the removed manual UPI
/// flow; they are kept so old payment documents still parse.
enum PaymentStatus { pending, verified, failed, refunded, submitted, rejected }

enum MessageType { text, image, contactShare }

enum NotificationType {
  newMessage,
  joinRequest,
  joinConfirmed,
  invoiceCreated,
  invoicePaid,
  adminReview,

  /// The account of the user changed — the deletion was scheduled or
  /// cancelled.
  account,

  /// A student wrote a review for a room.
  review,

  /// Anything the server could not classify.
  general,
}

extension RoomTypeX on RoomType {
  String get label => switch (this) {
    RoomType.single => 'Single Occupancy',
    RoomType.double => 'Double Occupancy',
    RoomType.triple => 'Triple Occupancy',
    RoomType.shared => 'Shared Room',
  };
}

extension FurnishingTypeX on FurnishingType {
  String get label => switch (this) {
    FurnishingType.unfurnished => 'Unfurnished',
    FurnishingType.semi => 'Semi Furnished',
    FurnishingType.fully => 'Fully Furnished',
  };
}

extension GenderPreferenceX on GenderPreference {
  String get label => switch (this) {
    GenderPreference.male => 'Male Only',
    GenderPreference.female => 'Female Only',
    GenderPreference.any => 'Any',
  };
}

extension RoomStatusX on RoomStatus {
  String get value => name;
  String get label => switch (this) {
    RoomStatus.available => 'Available',
    RoomStatus.occupied => 'Occupied',
    RoomStatus.inactive => 'Inactive',
    RoomStatus.draft => 'Draft',
  };
}

extension JoinRequestStatusX on JoinRequestStatus {
  String get value => name;
  String get label => switch (this) {
    JoinRequestStatus.pending => 'Pending',
    JoinRequestStatus.studentConfirmed => 'Student Confirmed',
    JoinRequestStatus.ownerConfirmed => 'Owner Confirmed',
    JoinRequestStatus.adminReviewed => 'Confirmed',
    JoinRequestStatus.rejected => 'Rejected',
    JoinRequestStatus.cancelled => 'Cancelled',
    JoinRequestStatus.autoClosed => 'Auto-closed',
  };
}

extension InvoiceStatusX on InvoiceStatus {
  String get value => name;
  String get label => switch (this) {
    InvoiceStatus.pending => 'Pending',
    InvoiceStatus.paid => 'Paid',
    InvoiceStatus.overdue => 'Overdue',
    InvoiceStatus.cancelled => 'Cancelled',
  };
}

extension PaymentStatusX on PaymentStatus {
  String get value => name;
  String get label => switch (this) {
    PaymentStatus.pending => 'Payment pending',
    PaymentStatus.verified => 'Paid',
    PaymentStatus.failed => 'Payment failed',
    PaymentStatus.refunded => 'Refunded',
    PaymentStatus.submitted => 'Submitted (legacy)',
    PaymentStatus.rejected => 'Rejected (legacy)',
  };

  /// Whether this is the legacy manual-UPI submission state.
  bool get isLegacy =>
      this == PaymentStatus.submitted || this == PaymentStatus.rejected;

  static PaymentStatus fromString(String value) {
    return switch (value.trim()) {
      'pending' => PaymentStatus.pending,
      'verified' => PaymentStatus.verified,
      'failed' => PaymentStatus.failed,
      'refunded' => PaymentStatus.refunded,
      'submitted' => PaymentStatus.submitted,
      'rejected' => PaymentStatus.rejected,
      'admin_reviewed' => PaymentStatus.verified,
      _ => PaymentStatus.pending,
    };
  }
}
