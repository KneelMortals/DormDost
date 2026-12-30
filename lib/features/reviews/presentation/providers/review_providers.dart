import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../../models/join_request_model.dart';
import '../../../../models/room_review_model.dart';
import '../../../../firebase/reviews/review_repository.dart';

/// The reviews of a room, newest first.
final roomReviewsProvider = FutureProvider.autoDispose
    .family<List<RoomReviewModel>, String>((ref, roomId) {
      return ref.watch(reviewRepositoryProvider).getRoomReviews(roomId);
    });

/// The average of the reviews of a room.
final roomReviewSummaryProvider = Provider.autoDispose
    .family<ReviewSummary, String>((ref, roomId) {
      final reviews =
          ref.watch(roomReviewsProvider(roomId)).valueOrNull ??
          const <RoomReviewModel>[];
      return ReviewSummary.fromReviews(reviews);
    });

/// The review the current student wrote for a room.
final myRoomReviewProvider = Provider.autoDispose
    .family<RoomReviewModel?, String>((ref, roomId) {
      final reviews =
          ref.watch(roomReviewsProvider(roomId)).valueOrNull ??
          const <RoomReviewModel>[];
      return ref.watch(reviewRepositoryProvider).myReviewFrom(reviews);
    });

/// The active (paid) booking of the current student for [roomId], if any.
///
/// An unpaid accepted request is not a booking yet: it can still be
/// cancelled or expire. The exact address and reviews therefore unlock only
/// once the platform fee is paid and the request is `adminReviewed`.
JoinRequestModel? activeBookingRequestFor(
  List<JoinRequestModel> requests,
  String roomId,
) {
  for (final request in requests) {
    if (request.roomId == roomId && request.isActiveBooking) return request;
  }
  return null;
}

/// Whether the current student has a paid, active booking for [roomId].
bool hasActiveBookingFor(List<JoinRequestModel> requests, String roomId) {
  return activeBookingRequestFor(requests, roomId) != null;
}

/// Whether the current student may review the room [roomId].
///
/// The server makes the same check (`ACTIVE_BOOKING_STATUSES` in
/// `functions/src/reviews.ts`), so the app never offers a review form the
/// server would refuse.
bool mayReviewRoom(List<JoinRequestModel> requests, String roomId) {
  return activeBookingRequestFor(requests, roomId) != null;
}
