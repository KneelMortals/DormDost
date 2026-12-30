import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'package:dormdost/core/index.dart';
import 'package:dormdost/features/auth/presentation/providers/auth_provider.dart';
import 'package:dormdost/features/notifications/presentation/providers/notification_providers.dart';
import 'package:dormdost/features/owners/presentation/providers/owner_providers.dart'
    as owner;
import 'package:dormdost/features/owners/presentation/screens/owner_dashboard_screen.dart';
import 'package:dormdost/features/payments/presentation/widgets/platform_fee_sheet.dart';
import 'package:dormdost/features/students/presentation/providers/student_providers.dart'
    as student;
import 'package:dormdost/features/students/presentation/screens/student_home_screen.dart';
import 'package:dormdost/firebase/functions/functions_service.dart';
import 'package:dormdost/firebase/owner/owner_repository.dart';
import 'package:dormdost/firebase/payments/payment_repository.dart';
import 'package:dormdost/models/join_request_model.dart';
import 'package:dormdost/services/user_location_provider.dart';

import 'support/audit_fakes.dart';

class _NeverFirebaseFunctions implements FirebaseFunctions {
  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw StateError('FirebaseFunctions is not available in the test');
}

class _FakeFunctionsService extends FunctionsService {
  _FakeFunctionsService() : super(_NeverFirebaseFunctions());
}

class _RecordingPaymentRepository extends PaymentRepository {
  _RecordingPaymentRepository() : super(_FakeFunctionsService());

  final List<String> orderRequests = [];

  @override
  Future<RazorpayOrderSession> createRazorpayOrder({
    required String requestId,
  }) async {
    orderRequests.add(requestId);
    return const RazorpayOrderSession(
      alreadySettled: true,
      settled: true,
      bookingConfirmed: true,
      message: 'This booking is already paid.',
    );
  }
}

JoinRequestModel _request({
  String requestId = 'JRQ-1',
  String roomTitle = 'Garden Flat',
  String studentName = 'Asha Rao',
  String studentGender = 'female',
  JoinRequestStatus status = JoinRequestStatus.ownerConfirmed,
  String platformFeePayer = 'student',
  DateTime? ownerConfirmedAt,
  double commissionPercentageAtJoin = 30,
}) {
  final now = DateTime.now();
  return JoinRequestModel(
    requestId: requestId,
    roomId: 'room-1',
    studentId: 'student-1',
    ownerId: 'owner-1',
    studentName: studentName,
    studentGender: studentGender,
    roomTitle: roomTitle,
    status: status,
    createdAt: now.subtract(const Duration(hours: 3)),
    ownerConfirmedAt:
        ownerConfirmedAt ?? now.subtract(const Duration(minutes: 30)),
    updatedAt: now,
    monthlyRentAtJoin: 5000,
    commissionPercentageAtJoin: commissionPercentageAtJoin,
    platformFeePayer: platformFeePayer,
  );
}

List<Override> _baseOverrides({UserRole role = UserRole.student}) {
  final uid = role == UserRole.owner ? 'owner-1' : 'student-1';
  final profile = auditUser(
    uid: uid,
    role: role,
    name: role == UserRole.owner ? 'Test Owner' : 'Test Student',
  );
  final user = auditMockUser(uid: uid, email: profile.email);
  return [
    currentUserProvider.overrideWithValue(user),
    authStateProvider.overrideWith((ref) => Stream.value(user)),
    authSessionProvider.overrideWith(
      (ref) => Stream.value(AuthSession(user: user, profile: profile)),
    ),
    userProfileProvider.overrideWith((ref, id) async => profile),
    userLocationProvider.overrideWith(() => FakeUserLocationNotifier()),
    unreadNotificationCountProvider.overrideWith((ref) => Stream.value(0)),
    notificationsProvider.overrideWith((ref) => Stream.value(const [])),
  ];
}

/// A tall test surface so the lazy dashboard list builds its lower sections.
void _useTallSurface(WidgetTester tester) {
  tester.view.physicalSize = const Size(800, 2600);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
}

void main() {
  testWidgets(
    'the student home shows every due payment as its own one-tap card, earliest first',
    (tester) async {
      final payments = _RecordingPaymentRepository();
      final now = DateTime.now();
      final later = _request(
        requestId: 'JRQ-LATER',
        roomTitle: 'Late Room',
        ownerConfirmedAt: now.subtract(const Duration(minutes: 10)),
      );
      final earliest = _request(
        requestId: 'JRQ-EARLIEST',
        roomTitle: 'Garden Flat',
        ownerConfirmedAt: now.subtract(const Duration(hours: 2)),
      );
      final ownerPayer = _request(
        requestId: 'JRQ-OWNER-PAYS',
        roomTitle: 'Owner Paid Room',
        platformFeePayer: 'owner',
      );

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            ..._baseOverrides(),
            paymentRepositoryProvider.overrideWithValue(payments),
            student.roomsSearchProvider.overrideWith(
              (ref) => Stream.value(const []),
            ),
            student.myJoinRequestsProvider.overrideWith(
              (ref) => Stream.value([later, ownerPayer, earliest]),
            ),
          ],
          child: const MaterialApp(home: StudentHomeScreen()),
        ),
      );
      await tester.pumpAndSettle();

      // Both student-paid requests are shown; the owner-paid one is not.
      expect(find.text('Platform fee due'), findsNWidgets(2));
      expect(
        find.textContaining('The owner accepted your request for Garden Flat'),
        findsOneWidget,
      );
      expect(
        find.textContaining('The owner accepted your request for Late Room'),
        findsOneWidget,
      );
      expect(find.textContaining('Owner Paid Room'), findsNothing);
      expect(find.textContaining('₹1,500'), findsWidgets);
      expect(find.text('2 bookings awaiting payment'), findsOneWidget);
      expect(
        find.textContaining(
          'You have 2 bookings awaiting payment. This one has the earliest deadline.',
        ),
        findsNothing,
      );
      expect(find.textContaining('Time left to pay:'), findsNWidgets(2));

      // The earliest deadline is on top so it is the first thing read.
      final earliestCard = find.byKey(
        const ValueKey('payment-due-JRQ-EARLIEST'),
      );
      final laterCard = find.byKey(const ValueKey('payment-due-JRQ-LATER'));
      expect(earliestCard, findsOneWidget);
      expect(laterCard, findsOneWidget);
      expect(
        tester.getTopLeft(earliestCard).dy,
        lessThan(tester.getTopLeft(laterCard).dy),
      );

      final payButton = find.descendant(
        of: earliestCard,
        matching: find.widgetWithText(AppButton, 'Pay ₹1,500 now'),
      );
      expect(payButton, findsOneWidget);
      await tester.tap(payButton);
      // The card shows a progress ring while the sheet is open, so pump the
      // sheet open without waiting for every animation to stop.
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pump();

      // One tap opens the payment sheet for the earliest request without
      // navigating away from the home screen.
      expect(payments.orderRequests, ['JRQ-EARLIEST']);
      expect(find.byType(PlatformFeeSheet), findsOneWidget);
      expect(find.text('Pay Platform Fee'), findsOneWidget);
      expect(find.text('This booking is already paid.'), findsOneWidget);

      Navigator.of(tester.element(find.byType(PlatformFeeSheet))).pop();
      await tester.pumpAndSettle();
      expect(find.byType(PlatformFeeSheet), findsNothing);
    },
  );

  testWidgets(
    'the student home hides the card when the owner pays or the booking is active',
    (tester) async {
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            ..._baseOverrides(),
            student.roomsSearchProvider.overrideWith(
              (ref) => Stream.value(const []),
            ),
            student.myJoinRequestsProvider.overrideWith(
              (ref) => Stream.value([
                _request(requestId: 'JRQ-OWNER', platformFeePayer: 'owner'),
                _request(
                  requestId: 'JRQ-ACTIVE',
                  status: JoinRequestStatus.adminReviewed,
                ),
                _request(
                  requestId: 'JRQ-PENDING',
                  status: JoinRequestStatus.pending,
                ),
              ]),
            ),
          ],
          child: const MaterialApp(home: StudentHomeScreen()),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Platform fee due'), findsNothing);
      expect(find.textContaining('Pay ₹'), findsNothing);
    },
  );

  testWidgets(
    'the owner dashboard shows the owner-paid request as a one-tap card',
    (tester) async {
      _useTallSurface(tester);
      final payments = _RecordingPaymentRepository();
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            ..._baseOverrides(role: UserRole.owner),
            paymentRepositoryProvider.overrideWithValue(payments),
            owner.ownerStatsProvider.overrideWith(
              (ref) => const OwnerStats(
                totalRooms: 1,
                availableRooms: 1,
                occupiedRooms: 0,
                pendingRequests: 0,
                awaitingPayment: 1,
                totalRevenue: 0,
              ),
            ),
            owner.myJoinRequestsProvider.overrideWith(
              (ref) => Stream.value([
                _request(
                  requestId: 'JRQ-OWNER-PAYS',
                  roomTitle: 'Garden Flat',
                  platformFeePayer: 'owner',
                ),
                _request(
                  requestId: 'JRQ-STUDENT-PAYS',
                  roomTitle: 'Student Paid Room',
                  platformFeePayer: 'student',
                ),
              ]),
            ),
          ],
          child: const MaterialApp(home: OwnerDashboardScreen()),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Platform fee due'), findsOneWidget);
      expect(
        find.textContaining('You accepted the request for Garden Flat'),
        findsOneWidget,
      );
      expect(
        find.textContaining(
          'Pay the ₹1,500 platform fee to confirm the booking.',
        ),
        findsOneWidget,
      );
      expect(find.textContaining('You have 1 bookings'), findsNothing);

      // The dashboard requests section lists the student, room and gender of
      // both requests, not only the payment reminder.
      expect(find.text('Student Requests'), findsOneWidget);
      expect(find.text('Asha Rao'), findsNWidgets(2));
      expect(find.text('Room: Garden Flat'), findsOneWidget);
      expect(find.text('Room: Student Paid Room'), findsOneWidget);
      expect(find.text('Gender: Female'), findsNWidgets(2));
      expect(find.text('Rent: ₹5,000/month'), findsNWidgets(2));

      await tester.tap(find.widgetWithText(AppButton, 'Pay ₹1,500 now'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pump();

      expect(payments.orderRequests, ['JRQ-OWNER-PAYS']);
      expect(find.byType(PlatformFeeSheet), findsOneWidget);
      expect(find.text('Pay the DormDost platform fee'), findsOneWidget);

      Navigator.of(tester.element(find.byType(PlatformFeeSheet))).pop();
      await tester.pumpAndSettle();
    },
  );

  testWidgets(
    'the owner dashboard shows every owner-paid due request as its own card',
    (tester) async {
      _useTallSurface(tester);
      final payments = _RecordingPaymentRepository();
      final now = DateTime.now();
      final later = _request(
        requestId: 'JRQ-OWNER-LATER',
        roomTitle: 'Late Owner Room',
        platformFeePayer: 'owner',
        ownerConfirmedAt: now.subtract(const Duration(minutes: 5)),
      );
      final earliest = _request(
        requestId: 'JRQ-OWNER-EARLIEST',
        roomTitle: 'Early Owner Room',
        platformFeePayer: 'owner',
        ownerConfirmedAt: now.subtract(const Duration(hours: 3)),
      );
      final studentPays = _request(
        requestId: 'JRQ-STUDENT-PAYS',
        roomTitle: 'Student Paid Room',
        platformFeePayer: 'student',
      );

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            ..._baseOverrides(role: UserRole.owner),
            paymentRepositoryProvider.overrideWithValue(payments),
            owner.ownerStatsProvider.overrideWith(
              (ref) => const OwnerStats(
                totalRooms: 2,
                availableRooms: 0,
                occupiedRooms: 0,
                pendingRequests: 0,
                awaitingPayment: 2,
                totalRevenue: 0,
              ),
            ),
            owner.myJoinRequestsProvider.overrideWith(
              (ref) => Stream.value([later, studentPays, earliest]),
            ),
          ],
          child: const MaterialApp(home: OwnerDashboardScreen()),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Platform fee due'), findsNWidgets(2));
      expect(
        find.textContaining('You accepted the request for Early Owner Room'),
        findsOneWidget,
      );
      expect(
        find.textContaining('You accepted the request for Late Owner Room'),
        findsOneWidget,
      );
      expect(find.textContaining('Student Paid Room'), findsOneWidget);
      expect(find.text('2 bookings awaiting payment'), findsOneWidget);

      final earliestCard = find.byKey(
        const ValueKey('payment-due-JRQ-OWNER-EARLIEST'),
      );
      final laterCard = find.byKey(
        const ValueKey('payment-due-JRQ-OWNER-LATER'),
      );
      expect(earliestCard, findsOneWidget);
      expect(laterCard, findsOneWidget);
      expect(
        tester.getTopLeft(earliestCard).dy,
        lessThan(tester.getTopLeft(laterCard).dy),
      );

      final payButton = find.descendant(
        of: earliestCard,
        matching: find.widgetWithText(AppButton, 'Pay ₹1,500 now'),
      );
      await tester.ensureVisible(payButton);
      await tester.tap(payButton);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pump();

      expect(payments.orderRequests, ['JRQ-OWNER-EARLIEST']);
      expect(find.byType(PlatformFeeSheet), findsOneWidget);

      Navigator.of(tester.element(find.byType(PlatformFeeSheet))).pop();
      await tester.pumpAndSettle();
    },
  );

  testWidgets('the owner dashboard hides the card for a student-paid request', (
    tester,
  ) async {
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          ..._baseOverrides(role: UserRole.owner),
          owner.ownerStatsProvider.overrideWith(
            (ref) => const OwnerStats(
              totalRooms: 1,
              availableRooms: 1,
              occupiedRooms: 0,
              pendingRequests: 0,
              awaitingPayment: 1,
              totalRevenue: 0,
            ),
          ),
          owner.myJoinRequestsProvider.overrideWith(
            (ref) => Stream.value([
              _request(
                requestId: 'JRQ-STUDENT-PAYS',
                platformFeePayer: 'student',
              ),
            ]),
          ),
        ],
        child: const MaterialApp(home: OwnerDashboardScreen()),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('Platform fee due'), findsNothing);
  });
}
