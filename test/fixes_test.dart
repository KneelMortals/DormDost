import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth_mocks/firebase_auth_mocks.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';

import 'package:dormdost/core/constants/enums.dart';
import 'package:dormdost/core/routing/app_router.dart';
import 'package:dormdost/core/routing/back_to_dashboard.dart';
import 'package:dormdost/core/motion/liquid_heart.dart';
import 'package:dormdost/core/widgets/common_widgets.dart';
import 'package:dormdost/features/auth/presentation/providers/auth_provider.dart';
import 'package:dormdost/features/messaging/presentation/providers/messaging_providers.dart';
import 'package:dormdost/features/students/presentation/providers/student_providers.dart';
import 'package:dormdost/features/students/presentation/screens/room_detail_screen.dart';
import 'package:dormdost/firebase/functions/functions_service.dart';
import 'package:dormdost/firebase/messaging/conversation_repository.dart';
import 'package:dormdost/firebase/payments/payment_repository.dart';
import 'package:dormdost/firebase/student/student_join_request_repository.dart';
import 'package:dormdost/firebase/student/student_repository.dart';
import 'package:dormdost/models/interaction_model.dart';
import 'package:dormdost/models/room_model.dart';
import 'package:dormdost/models/user_model.dart';
import 'package:dormdost/services/user_location_provider.dart';

// ---------------------------------------------------------------------------
// Test doubles.
// ---------------------------------------------------------------------------

class _FakeFirestore implements FirebaseFirestore {
  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnimplementedError('Firestore is not available in the test');
}

class _FakeStudentRepository extends StudentRepository {
  _FakeStudentRepository()
    : super(firestore: _FakeFirestore(), auth: MockFirebaseAuth());

  bool saved = false;
  int toggleCalls = 0;
  final List<String> toggledRoomIds = [];
  Completer<bool>? pendingIsRoomSaved;

  @override
  Future<bool> isRoomSaved(String roomId) async {
    if (pendingIsRoomSaved != null) {
      return pendingIsRoomSaved!.future;
    }
    return saved;
  }

  @override
  Future<bool> toggleSavedRoom(String roomId) async {
    toggleCalls++;
    toggledRoomIds.add(roomId);
    saved = !saved;
    return saved;
  }
}

class _FakeLocationNotifier extends UserLocationNotifier {
  @override
  UserLocation? build() => null;
}

/// Records the identifiers used to open a room-owner conversation.
class _RecordingConversationRepository extends ConversationRepository {
  _RecordingConversationRepository()
    : super(
        firestore: _FakeFirestore(),
        auth: MockFirebaseAuth(),
        functions: _NeverCalledFunctionsService(),
      );

  String? openedPeerId;
  String? openedRoomId;
  String? openedRequestId;

  @override
  Future<ConversationOpenResult> openConversation(
    String otherUserId, {
    String? roomId,
    String? requestId,
  }) async {
    openedPeerId = otherUserId;
    openedRoomId = roomId;
    openedRequestId = requestId;
    return ConversationOpenResult(
      conversationId: 'conversation-1',
      peerId: otherUserId,
      peerName: 'Meera Nair',
      peerRole: 'owner',
      roomId: roomId ?? '',
      roomTitle: 'Test room',
      requestId: requestId,
      canSend: true,
    );
  }
}

RoomModel _room({String ownerId = 'owner-1', List<String> images = const []}) {
  final now = DateTime(2026, 1, 1);
  return RoomModel(
    roomId: 'room-1',
    ownerId: ownerId,
    title: 'Test room',
    description: 'A room for the test',
    monthlyRent: 12000,
    securityDeposit: 30000,
    location: const Location(city: 'Bengaluru', state: 'Karnataka'),
    roomType: RoomType.single,
    furnishing: FurnishingType.semi,
    availableFrom: now,
    amenities: const ['WiFi'],
    occupancy: 1,
    genderPreference: GenderPreference.any,
    images: images,
    status: RoomStatus.available,
    createdAt: now,
    updatedAt: now,
  );
}

void main() {
  group('the owner cannot book their own room', () {
    testWidgets('the booking buttons are gone on their own listing', (
      tester,
    ) async {
      final user = MockUser(uid: 'owner-1', email: 'owner@example.com');

      final router = GoRouter(
        initialLocation: '/room/room-1',
        routes: [
          GoRoute(
            path: '/room/:roomId',
            builder: (context, state) =>
                RoomDetailScreen(roomId: state.pathParameters['roomId']!),
          ),
        ],
      );

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            currentUserProvider.overrideWithValue(user),
            currentUserRoleProvider.overrideWithValue(UserRole.owner),
            authStateProvider.overrideWith((ref) => Stream.value(user)),
            roomProvider.overrideWith((ref, roomId) => Stream.value(_room())),
            userLocationProvider.overrideWith(_FakeLocationNotifier.new),
            studentRepositoryProvider.overrideWithValue(
              _FakeStudentRepository(),
            ),
            studentJoinRequestProvider.overrideWithValue(
              StudentJoinRequestRepository(
                firestore: _FakeFirestore(),
                auth: MockFirebaseAuth(),
                functions: _NeverCalledFunctionsService(),
              ),
            ),
          ],
          child: MaterialApp.router(routerConfig: router),
        ),
      );
      await tester.pumpAndSettle();

      // The owner sees their own listing — not a booking button.
      expect(
        find.text('This is your listing. You cannot book your own room.'),
        findsOneWidget,
      );
      expect(find.widgetWithText(AppButton, 'Request to Book'), findsNothing);
      expect(find.widgetWithText(AppButton, 'Message owner'), findsNothing);
    });

    testWidgets('a student still gets the booking button', (tester) async {
      final user = MockUser(uid: 'student-1', email: 'student@example.com');

      final router = GoRouter(
        initialLocation: '/room/room-1',
        routes: [
          GoRoute(
            path: '/room/:roomId',
            builder: (context, state) =>
                RoomDetailScreen(roomId: state.pathParameters['roomId']!),
          ),
        ],
      );

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            currentUserProvider.overrideWithValue(user),
            currentUserRoleProvider.overrideWithValue(UserRole.student),
            authStateProvider.overrideWith((ref) => Stream.value(user)),
            roomProvider.overrideWith((ref, roomId) => Stream.value(_room())),
            userLocationProvider.overrideWith(_FakeLocationNotifier.new),
            studentRepositoryProvider.overrideWithValue(
              _FakeStudentRepository(),
            ),
          ],
          child: MaterialApp.router(routerConfig: router),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.widgetWithText(AppButton, 'Request to Book'), findsOneWidget);
    });
    testWidgets('an owner cannot book somebody else\'s room', (tester) async {
      final user = MockUser(uid: 'owner-1', email: 'owner@example.com');

      final router = GoRouter(
        initialLocation: '/room/room-1',
        routes: [
          GoRoute(
            path: '/room/:roomId',
            builder: (context, state) =>
                RoomDetailScreen(roomId: state.pathParameters['roomId']!),
          ),
        ],
      );
      addTearDown(router.dispose);

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            currentUserProvider.overrideWithValue(user),
            currentUserRoleProvider.overrideWithValue(UserRole.owner),
            authStateProvider.overrideWith((ref) => Stream.value(user)),
            roomProvider.overrideWith(
              (ref, roomId) => Stream.value(_room(ownerId: 'owner-2')),
            ),
            userLocationProvider.overrideWith(_FakeLocationNotifier.new),
            studentRepositoryProvider.overrideWithValue(
              _FakeStudentRepository(),
            ),
          ],
          child: MaterialApp.router(routerConfig: router),
        ),
      );
      await tester.pumpAndSettle();

      expect(
        find.text(
          'Room owners cannot book rooms. You can manage your own listings '
          'and booking requests instead.',
        ),
        findsOneWidget,
      );
      expect(find.widgetWithText(AppButton, 'Request to Book'), findsNothing);
    });
  });

  group('room-owner messaging', () {
    testWidgets('a student opens the owner conversation with the room id', (
      tester,
    ) async {
      final user = MockUser(uid: 'student-1', email: 'student@example.com');
      final repository = _RecordingConversationRepository();
      final router = GoRouter(
        initialLocation: '/room/room-1',
        routes: [
          GoRoute(
            path: '/room/:roomId',
            builder: (context, state) =>
                RoomDetailScreen(roomId: state.pathParameters['roomId']!),
          ),
          GoRoute(
            path: '/chat/:conversationId',
            builder: (context, state) => Scaffold(
              body: Text(
                'Opened ${state.uri.queryParameters['peer']} '
                '${state.uri.queryParameters['room']}',
              ),
            ),
          ),
        ],
      );
      addTearDown(router.dispose);

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            currentUserProvider.overrideWithValue(user),
            currentUserRoleProvider.overrideWithValue(UserRole.student),
            authStateProvider.overrideWith((ref) => Stream.value(user)),
            roomProvider.overrideWith(
              (ref, roomId) => Stream.value(_room(ownerId: 'owner-1')),
            ),
            myJoinRequestsProvider.overrideWith(
              (ref) => Stream.value(const []),
            ),
            roomContactDetailsProvider.overrideWith(
              (ref, roomId) async => const RoomContactDetails(
                roomId: 'room-1',
                roomTitle: 'Test room',
                ownerId: 'owner-1',
                ownerName: 'Meera Nair',
                canContact: true,
              ),
            ),
            conversationRepositoryProvider.overrideWithValue(repository),
            userLocationProvider.overrideWith(_FakeLocationNotifier.new),
            studentRepositoryProvider.overrideWithValue(
              _FakeStudentRepository(),
            ),
          ],
          child: MaterialApp.router(routerConfig: router),
        ),
      );
      await tester.pumpAndSettle();

      final messageButton = find.widgetWithText(AppButton, 'Message owner');
      expect(messageButton, findsOneWidget);
      await tester.dragUntilVisible(
        messageButton,
        find.byType(CustomScrollView),
        const Offset(0, -400),
      );
      await tester.pumpAndSettle();
      await tester.tap(messageButton);
      await tester.pumpAndSettle();

      expect(repository.openedPeerId, 'owner-1');
      expect(repository.openedRoomId, 'room-1');
      expect(repository.openedRequestId, isNull);
      expect(find.text('Opened owner-1 room-1'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });
  });

  group('the room photo gallery', () {
    testWidgets('a student can reach every photo uploaded by the owner', (
      tester,
    ) async {
      const images = [
        'https://example.com/room-photo-1.jpg',
        'https://example.com/room-photo-2.jpg',
        'https://example.com/room-photo-3.jpg',
      ];
      final user = MockUser(uid: 'student-1', email: 'student@example.com');
      final router = GoRouter(
        initialLocation: '/room/room-1',
        routes: [
          GoRoute(
            path: '/room/:roomId',
            builder: (context, state) =>
                RoomDetailScreen(roomId: state.pathParameters['roomId']!),
          ),
        ],
      );
      addTearDown(router.dispose);

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            currentUserProvider.overrideWithValue(user),
            currentUserRoleProvider.overrideWithValue(UserRole.student),
            authStateProvider.overrideWith((ref) => Stream.value(user)),
            roomProvider.overrideWith(
              (ref, roomId) => Stream.value(_room(images: images)),
            ),
            myJoinRequestsProvider.overrideWith(
              (ref) => Stream.value(const []),
            ),
            userLocationProvider.overrideWith(_FakeLocationNotifier.new),
            studentRepositoryProvider.overrideWithValue(
              _FakeStudentRepository(),
            ),
          ],
          child: MaterialApp.router(routerConfig: router),
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));

      // The room uses a swipeable gallery instead of a single hero image.
      expect(find.byType(PageView), findsOneWidget);

      // Every photo also has its own thumbnail, so none of them is hidden.
      for (final image in images) {
        expect(
          find.byKey(ValueKey('room-gallery-thumbnail-$image')),
          findsOneWidget,
        );
      }
      expect(find.text('1 / ${images.length}'), findsOneWidget);

      // Selecting another thumbnail opens that exact photo full-screen.
      await tester.tap(
        find.byKey(
          const ValueKey(
            'room-gallery-thumbnail-https://example.com/room-photo-2.jpg',
          ),
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));

      expect(find.byKey(const ValueKey('room-image-viewer')), findsOneWidget);
      expect(
        find.byKey(const ValueKey('room-image-viewer-page-count')),
        findsOneWidget,
      );
      expect(find.text('2 / ${images.length}'), findsNWidgets(2));

      await tester.tap(find.byKey(const ValueKey('room-image-viewer-close')));
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      await tester.pump();

      // Closing the viewer leaves the detail gallery on the selected photo.
      expect(find.byKey(const ValueKey('room-image-viewer')), findsNothing);
      expect(find.text('2 / ${images.length}'), findsOneWidget);
      expect(find.text('2 of ${images.length}'), findsOneWidget);
    });
  });

  group('room interaction metadata', () {
    testWidgets('an unavailable owner status fails closed', (tester) async {
      final user = MockUser(uid: 'student-1', email: 'student@example.com');

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            currentUserProvider.overrideWithValue(user),
            currentUserRoleProvider.overrideWithValue(UserRole.student),
            authStateProvider.overrideWith((ref) => Stream.value(user)),
            roomProvider.overrideWith(
              (ref, roomId) => Stream.value(_room(ownerId: 'owner-1')),
            ),
            myJoinRequestsProvider.overrideWith(
              (ref) => Stream.value(const []),
            ),
            roomContactDetailsProvider.overrideWith(
              (ref, roomId) async =>
                  throw Exception('interaction details unavailable'),
            ),
            userLocationProvider.overrideWith(_FakeLocationNotifier.new),
            studentRepositoryProvider.overrideWithValue(
              _FakeStudentRepository(),
            ),
          ],
          child: const MaterialApp(home: RoomDetailScreen(roomId: 'room-1')),
        ),
      );
      await tester.pumpAndSettle();

      expect(
        find.text(
          'Could not verify the participant status. New messages and booking '
          'progression are paused.',
        ),
        findsOneWidget,
      );
      expect(
        tester
            .widget<AppButton>(find.widgetWithText(AppButton, 'Message owner'))
            .onPressed,
        isNull,
      );
      expect(
        tester
            .widget<AppButton>(
              find.widgetWithText(AppButton, 'Request to Book'),
            )
            .onPressed,
        isNull,
      );
    });

    testWidgets('a loading owner status fails closed', (tester) async {
      final user = MockUser(uid: 'student-1', email: 'student@example.com');
      final pendingDetails = Completer<RoomContactDetails>();

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            currentUserProvider.overrideWithValue(user),
            currentUserRoleProvider.overrideWithValue(UserRole.student),
            authStateProvider.overrideWith((ref) => Stream.value(user)),
            roomProvider.overrideWith(
              (ref, roomId) => Stream.value(_room(ownerId: 'owner-1')),
            ),
            myJoinRequestsProvider.overrideWith(
              (ref) => Stream.value(const []),
            ),
            roomContactDetailsProvider.overrideWith(
              (ref, roomId) => pendingDetails.future,
            ),
            userLocationProvider.overrideWith(_FakeLocationNotifier.new),
            studentRepositoryProvider.overrideWithValue(
              _FakeStudentRepository(),
            ),
          ],
          child: const MaterialApp(home: RoomDetailScreen(roomId: 'room-1')),
        ),
      );
      await tester.pump();

      expect(find.text('Checking contact status…'), findsOneWidget);
      expect(
        tester
            .widget<AppButton>(find.widgetWithText(AppButton, 'Message owner'))
            .onPressed,
        isNull,
      );
      expect(
        tester
            .widget<AppButton>(
              find.widgetWithText(AppButton, 'Request to Book'),
            )
            .onPressed,
        isNull,
      );

      pendingDetails.complete(
        const RoomContactDetails(
          roomId: 'room-1',
          roomTitle: 'Test room',
          ownerId: 'owner-1',
          ownerName: 'Meera Nair',
        ),
      );
      await tester.pumpAndSettle();
    });
  });

  group('a blocked room contact', () {
    testWidgets('disables contact and booking but keeps unblock available', (
      tester,
    ) async {
      final user = MockUser(uid: 'student-1', email: 'student@example.com');

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            currentUserProvider.overrideWithValue(user),
            currentUserRoleProvider.overrideWithValue(UserRole.student),
            authStateProvider.overrideWith((ref) => Stream.value(user)),
            roomProvider.overrideWith(
              (ref, roomId) => Stream.value(_room(ownerId: 'owner-1')),
            ),
            myJoinRequestsProvider.overrideWith(
              (ref) => Stream.value(const []),
            ),
            roomContactDetailsProvider.overrideWith(
              (ref, roomId) async => const RoomContactDetails(
                roomId: 'room-1',
                roomTitle: 'Test room',
                ownerId: 'owner-1',
                ownerName: 'Meera Nair',
                blockedByMe: true,
                blockedMe: false,
                canContact: false,
              ),
            ),
            userLocationProvider.overrideWith(_FakeLocationNotifier.new),
            studentRepositoryProvider.overrideWithValue(
              _FakeStudentRepository(),
            ),
          ],
          child: const MaterialApp(home: RoomDetailScreen(roomId: 'room-1')),
        ),
      );
      await tester.pumpAndSettle();

      expect(
        tester
            .widget<AppButton>(find.widgetWithText(AppButton, 'Message owner'))
            .onPressed,
        isNull,
      );
      expect(
        tester
            .widget<AppButton>(
              find.widgetWithText(AppButton, 'Request to Book'),
            )
            .onPressed,
        isNull,
      );
      expect(
        tester
            .widget<AppButton>(find.widgetWithText(AppButton, 'Unblock Owner'))
            .onPressed,
        isNotNull,
      );
    });

    testWidgets('saving a room shows the Added in saved popup', (tester) async {
      final user = MockUser(uid: 'student-1', email: 'student@example.com');
      final repository = _FakeStudentRepository();

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            currentUserProvider.overrideWithValue(user),
            currentUserRoleProvider.overrideWithValue(UserRole.student),
            authStateProvider.overrideWith((ref) => Stream.value(user)),
            roomProvider.overrideWith(
              (ref, roomId) => Stream.value(_room(ownerId: 'owner-1')),
            ),
            myJoinRequestsProvider.overrideWith(
              (ref) => Stream.value(const []),
            ),
            roomContactDetailsProvider.overrideWith(
              (ref, roomId) async => const RoomContactDetails(
                roomId: 'room-1',
                roomTitle: 'Test room',
                ownerId: 'owner-1',
                ownerName: 'Meera Nair',
              ),
            ),
            userLocationProvider.overrideWith(_FakeLocationNotifier.new),
            studentRepositoryProvider.overrideWithValue(repository),
          ],
          child: const MaterialApp(home: RoomDetailScreen(roomId: 'room-1')),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.byType(LiquidHeart));
      await tester.pumpAndSettle();

      expect(repository.toggleCalls, 1);
      expect(repository.toggledRoomIds, ['room-1']);
      expect(find.text('Added in saved'), findsOneWidget);

      await tester.tap(find.byType(LiquidHeart));
      await tester.pumpAndSettle();

      expect(repository.toggleCalls, 2);
      expect(find.text('Removed from saved'), findsOneWidget);
    });

    testWidgets(
      'tapping the heart before isRoomSaved resolves uses the authoritative server result and ignores stale reads',
      (tester) async {
        final user = MockUser(uid: 'student-1', email: 'student@example.com');
        final initialLoad = Completer<bool>();
        final repository = _FakeStudentRepository()
          ..saved = true
          ..pendingIsRoomSaved = initialLoad;

        await tester.pumpWidget(
          ProviderScope(
            overrides: [
              currentUserProvider.overrideWithValue(user),
              currentUserRoleProvider.overrideWithValue(UserRole.student),
              authStateProvider.overrideWith((ref) => Stream.value(user)),
              roomProvider.overrideWith((ref, roomId) => Stream.value(_room())),
              myJoinRequestsProvider.overrideWith(
                (ref) => Stream.value(const []),
              ),
              roomContactDetailsProvider.overrideWith(
                (ref, roomId) async => const RoomContactDetails(
                  roomId: 'room-1',
                  roomTitle: 'Test room',
                  ownerId: 'owner-1',
                  ownerName: 'Meera Nair',
                ),
              ),
              userLocationProvider.overrideWith(_FakeLocationNotifier.new),
              studentRepositoryProvider.overrideWithValue(repository),
            ],
            child: const MaterialApp(home: RoomDetailScreen(roomId: 'room-1')),
          ),
        );
        await tester.pump();

        // Tap before isRoomSaved completes: the room was already saved on the
        // server, so toggleSavedRoom removes it and returns false.
        await tester.tap(find.byType(LiquidHeart));
        await tester.pumpAndSettle();

        expect(repository.toggleCalls, 1);
        expect(find.text('Removed from saved'), findsOneWidget);
        expect(find.text('Added in saved'), findsNothing);
        expect(
          tester.widget<LiquidHeart>(find.byType(LiquidHeart)).filled,
          isFalse,
        );

        // Now complete the stale initial read (`true`) — it must not clobber
        // the newer toggle result (`false`).
        initialLoad.complete(true);
        await tester.pumpAndSettle();
        expect(
          tester.widget<LiquidHeart>(find.byType(LiquidHeart)).filled,
          isFalse,
        );
      },
    );
  });

  group('the back button', () {
    /// A router with a shell — the shape of the real navigation.
    GoRouter buildRouter({String initialLocation = '/student/home'}) {
      return GoRouter(
        initialLocation: initialLocation,
        routes: [
          ShellRoute(
            builder: (context, state, child) => BackToPreviousPage(
              location: state.uri.path,
              child: Scaffold(body: child),
            ),
            routes: [
              GoRoute(
                path: '/student/home',
                builder: (context, state) =>
                    const Scaffold(body: Center(child: Text('Student Home'))),
              ),
              GoRoute(
                path: '/student/search',
                builder: (context, state) =>
                    const Scaffold(body: Center(child: Text('Student Search'))),
              ),
              GoRoute(
                path: '/student/requests',
                builder: (context, state) => const Scaffold(
                  body: Center(child: Text('Student Requests')),
                ),
              ),
            ],
          ),
        ],
      );
    }

    Future<void> pumpApp(
      WidgetTester tester,
      GoRouter router,
      MockUser user,
    ) async {
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            currentUserProvider.overrideWithValue(user),
            authStateProvider.overrideWith((ref) => Stream.value(user)),
            authSessionProvider.overrideWith(
              (ref) => Stream.value(AuthSession(user: user)),
            ),
          ],
          child: MaterialApp.router(routerConfig: router),
        ),
      );
      await tester.pumpAndSettle();
    }

    /// The **system back button** — the same way Android delivers it.
    Future<void> pressSystemBack(WidgetTester tester) async {
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
    }

    testWidgets('goes back to the previous page', (tester) async {
      final user = MockUser(uid: 'student-1', email: 'student@example.com');
      final router = buildRouter();

      await pumpApp(tester, router, user);
      expect(find.text('Student Home'), findsOneWidget);

      // The user opens the search.
      router.go('/student/search');
      await tester.pumpAndSettle();
      expect(find.text('Student Search'), findsOneWidget);

      // The system back button.
      await pressSystemBack(tester);

      // The user is back on the page they came from — not out of the app.
      expect(find.text('Student Home'), findsOneWidget);
      expect(
        router.routerDelegate.currentConfiguration.uri.path,
        '/student/home',
      );
    });

    testWidgets('goes back through the whole history', (tester) async {
      final user = MockUser(uid: 'student-1', email: 'student@example.com');
      final router = buildRouter();

      await pumpApp(tester, router, user);

      router.go('/student/search');
      await tester.pumpAndSettle();
      router.go('/student/requests');
      await tester.pumpAndSettle();
      expect(find.text('Student Requests'), findsOneWidget);

      await pressSystemBack(tester);
      expect(find.text('Student Search'), findsOneWidget);

      await pressSystemBack(tester);
      expect(find.text('Student Home'), findsOneWidget);
      expect(
        router.routerDelegate.currentConfiguration.uri.path,
        '/student/home',
      );
    });

    testWidgets('after the sign-in the back button does not lead to the login '
        'screen', (tester) async {
      final user = MockUser(uid: 'student-1', email: 'student@example.com');

      final router = GoRouter(
        initialLocation: '/login',
        routes: [
          GoRoute(
            path: '/login',
            builder: (context, state) => const BackToPreviousPage(
              location: '/login',
              child: Scaffold(body: Center(child: Text('Login'))),
            ),
          ),
          ShellRoute(
            builder: (context, state, child) => BackToPreviousPage(
              location: state.uri.path,
              child: Scaffold(body: child),
            ),
            routes: [
              GoRoute(
                path: '/student/home',
                builder: (context, state) =>
                    const Scaffold(body: Center(child: Text('Student Home'))),
              ),
              GoRoute(
                path: '/student/search',
                builder: (context, state) =>
                    const Scaffold(body: Center(child: Text('Student Search'))),
              ),
            ],
          ),
        ],
      );

      await pumpApp(tester, router, user);
      expect(find.text('Login'), findsOneWidget);

      // The user signs in — the app lands on the dashboard.
      router.go('/student/home');
      await tester.pumpAndSettle();

      router.go('/student/search');
      await tester.pumpAndSettle();

      // The back button leads to the dashboard — not to the login screen.
      await pressSystemBack(tester);

      expect(find.text('Student Home'), findsOneWidget);
      expect(
        router.routerDelegate.currentConfiguration.uri.path,
        '/student/home',
      );
    });

    testWidgets('on the first page it asks for a second press before the app '
        'closes', (tester) async {
      final user = MockUser(uid: 'student-1', email: 'student@example.com');
      final router = buildRouter();

      // The calls to the platform — `SystemNavigator.pop` closes the app.
      final platformCalls = <MethodCall>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(SystemChannels.platform, (call) async {
            platformCalls.add(call);
            return null;
          });
      addTearDown(() {
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(SystemChannels.platform, null);
      });

      await pumpApp(tester, router, user);
      expect(find.text('Student Home'), findsOneWidget);

      // The first press — the app stays open and asks for a confirmation.
      await tester.binding.handlePopRoute();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      expect(find.text('Press back again to leave DormDost'), findsOneWidget);
      expect(
        platformCalls.where((c) => c.method == 'SystemNavigator.pop'),
        isEmpty,
      );
      expect(
        router.routerDelegate.currentConfiguration.uri.path,
        '/student/home',
      );

      // The second press — now the app really closes.
      await tester.binding.handlePopRoute();
      await tester.pump();

      expect(
        platformCalls.where((c) => c.method == 'SystemNavigator.pop').length,
        1,
      );
    });
  });

  group('the back button on a section screen', () {
    /// The real shells — they know which screen is a section and which one
    /// is the dashboard of the role.
    GoRouter buildOwnerRouter() {
      return GoRouter(
        initialLocation: '/owner/dashboard',
        routes: [
          ShellRoute(
            builder: (context, state, child) =>
                OwnerShell(location: state.uri.path, child: child),
            routes: [
              GoRoute(
                path: '/owner/dashboard',
                builder: (context, state) => const Scaffold(
                  body: Center(child: Text('Owner Dashboard')),
                ),
              ),
              GoRoute(
                path: '/owner/rooms',
                builder: (context, state) =>
                    const Scaffold(body: Center(child: Text('Owner Rooms'))),
              ),
              GoRoute(
                path: '/owner/requests',
                builder: (context, state) =>
                    const Scaffold(body: Center(child: Text('Owner Requests'))),
              ),
              GoRoute(
                path: '/owner/invoices',
                builder: (context, state) =>
                    const Scaffold(body: Center(child: Text('Owner Invoices'))),
              ),
            ],
          ),
        ],
      );
    }

    GoRouter buildAdminRouter() {
      return GoRouter(
        initialLocation: '/admin/dashboard',
        routes: [
          ShellRoute(
            builder: (context, state, child) =>
                AdminShell(location: state.uri.path, child: child),
            routes: [
              GoRoute(
                path: '/admin/dashboard',
                builder: (context, state) => const Scaffold(
                  body: Center(child: Text('Admin Dashboard')),
                ),
              ),
              GoRoute(
                path: '/admin/payments',
                builder: (context, state) =>
                    const Scaffold(body: Center(child: Text('Admin Payments'))),
              ),
              GoRoute(
                path: '/admin/users',
                builder: (context, state) =>
                    const Scaffold(body: Center(child: Text('Admin Users'))),
              ),
            ],
          ),
        ],
      );
    }

    Future<void> pumpApp(
      WidgetTester tester,
      GoRouter router,
      MockUser user,
    ) async {
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            currentUserProvider.overrideWithValue(user),
            authStateProvider.overrideWith((ref) => Stream.value(user)),
          ],
          child: MaterialApp.router(routerConfig: router),
        ),
      );
      await tester.pumpAndSettle();
    }

    Future<void> pressSystemBack(WidgetTester tester) async {
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
    }

    for (final section in [
      '/owner/rooms',
      '/owner/requests',
      '/owner/invoices',
    ]) {
      testWidgets('the back button on $section leads to the dashboard', (
        tester,
      ) async {
        final user = MockUser(uid: 'owner-1', email: 'owner@example.com');
        final router = buildOwnerRouter();
        addTearDown(router.dispose);

        await pumpApp(tester, router, user);

        router.go(section);
        await tester.pumpAndSettle();

        await pressSystemBack(tester);

        // The dashboard — and **not** out of the app.
        expect(find.text('Owner Dashboard'), findsOneWidget);
        expect(
          router.routerDelegate.currentConfiguration.uri.path,
          '/owner/dashboard',
        );
      });
    }

    testWidgets('the back button on an admin screen leads to the dashboard', (
      tester,
    ) async {
      final user = MockUser(uid: 'admin-1', email: 'admin@example.com');
      final router = buildAdminRouter();
      addTearDown(router.dispose);

      await pumpApp(tester, router, user);

      router.go('/admin/payments');
      await tester.pumpAndSettle();
      expect(find.text('Admin Payments'), findsOneWidget);

      await pressSystemBack(tester);

      expect(find.text('Admin Dashboard'), findsOneWidget);
      expect(
        router.routerDelegate.currentConfiguration.uri.path,
        '/admin/dashboard',
      );
    });

    testWidgets('the back button on a section does not walk through the '
        'other tabs', (tester) async {
      final user = MockUser(uid: 'owner-1', email: 'owner@example.com');
      final router = buildOwnerRouter();
      addTearDown(router.dispose);

      await pumpApp(tester, router, user);

      // The owner walks through the tabs …
      router.go('/owner/rooms');
      await tester.pumpAndSettle();
      router.go('/owner/requests');
      await tester.pumpAndSettle();
      router.go('/owner/invoices');
      await tester.pumpAndSettle();

      // … and the back button leads to the **dashboard**, not to the tab
      // they came from.
      await pressSystemBack(tester);

      expect(find.text('Owner Dashboard'), findsOneWidget);
    });

    testWidgets('a second back press on the dashboard asks to leave the app', (
      tester,
    ) async {
      final user = MockUser(uid: 'owner-1', email: 'owner@example.com');
      final router = buildOwnerRouter();
      addTearDown(router.dispose);

      final platformCalls = <MethodCall>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(SystemChannels.platform, (call) async {
            platformCalls.add(call);
            return null;
          });
      addTearDown(() {
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(SystemChannels.platform, null);
      });

      await pumpApp(tester, router, user);

      router.go('/owner/rooms');
      await tester.pumpAndSettle();

      // The first back press leads to the dashboard …
      await pressSystemBack(tester);
      expect(find.text('Owner Dashboard'), findsOneWidget);

      // … and the history is reset, so the next press asks to leave the
      // app instead of going back to "My Rooms".
      await tester.binding.handlePopRoute();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      expect(find.text('Press back again to leave DormDost'), findsOneWidget);
      expect(
        platformCalls.where((c) => c.method == 'SystemNavigator.pop'),
        isEmpty,
      );
    });
  });

  group('the Razorpay order session', () {
    test('knows whether this caller has to pay', () {
      final session = RazorpayOrderSession.fromData({
        'alreadySettled': false,
        'feeWaived': false,
        'youPay': true,
        'settled': false,
        'bookingConfirmed': false,
        'studentPays': false,
        'payer': 'owner',
        'amount': 3600.0,
        'feePercentage': 30.0,
        'currency': 'INR',
        'keyId': 'rzp_test_key',
        'razorpayOrderId': 'order_ABC123',
        'amountPaise': 360000,
        'name': 'DormDost',
        'description': 'Platform fee for booking JRQ-1',
        'prefill': {
          'name': 'Owner One',
          'email': 'owner@example.com',
          'contact': '+919876500000',
        },
        'notes': {'requestId': 'JRQ-1'},
      });

      // The owner has to pay — the sheet opens Razorpay Checkout.
      expect(session.youPay, isTrue);
      expect(session.studentPays, isFalse);
      expect(session.payer, 'owner');
      expect(session.requiresCheckout, isTrue);
      expect(session.amountPaise, 360000);
      expect(session.prefillName, 'Owner One');
      expect(session.notes['requestId'], 'JRQ-1');
    });

    test('the student only sees who has to pay', () {
      final session = RazorpayOrderSession.fromData({
        'amount': 3600.0,
        'feePercentage': 30.0,
        'payer': 'owner',
        'studentPays': false,
        'youPay': false,
      });

      expect(session.youPay, isFalse);
      expect(session.alreadySettled, isFalse);
      expect(session.requiresCheckout, isFalse);
    });

    test('a waived fee needs no checkout', () {
      final session = RazorpayOrderSession.fromData({
        'feeWaived': true,
        'bookingConfirmed': true,
        'settled': true,
        'youPay': true,
        'payer': 'student',
        'amount': 0,
        'feePercentage': 0,
        'message': 'No platform fee is due for this booking.',
      });

      expect(session.feeWaived, isTrue);
      expect(session.bookingConfirmed, isTrue);
      expect(session.requiresCheckout, isFalse);
    });

    test('an already settled fee needs no checkout', () {
      final session = RazorpayOrderSession.fromData({
        'alreadySettled': true,
        'settled': true,
        'youPay': true,
        'amount': 3600.0,
      });

      expect(session.alreadySettled, isTrue);
      expect(session.requiresCheckout, isFalse);
    });

    test('an incomplete session never opens checkout', () {
      const missingOrder = RazorpayOrderSession(
        youPay: true,
        keyId: 'rzp_test_key',
        amountPaise: 360000,
      );
      const missingAmount = RazorpayOrderSession(
        youPay: true,
        keyId: 'rzp_test_key',
        razorpayOrderId: 'order_ABC123',
      );
      const missingKey = RazorpayOrderSession(
        youPay: true,
        razorpayOrderId: 'order_ABC123',
        amountPaise: 360000,
      );

      expect(missingOrder.requiresCheckout, isFalse);
      expect(missingAmount.requiresCheckout, isFalse);
      expect(missingKey.requiresCheckout, isFalse);
    });
  });

  group('the Razorpay verification result', () {
    test('a confirmed booking is recognised', () {
      final result = RazorpayVerificationResult.fromData({
        'success': true,
        'status': 'verified',
        'bookingConfirmed': true,
        'alreadySettled': false,
        'amount': 3600.0,
        'currency': 'inr',
        'invoiceId': 'INV-JRQ-1',
      });

      expect(result.isConfirmed, isTrue);
      expect(result.isRefund, isFalse);
      expect(result.currency, 'INR');
      expect(result.invoiceId, 'INV-JRQ-1');
      expect(result.refundId, isNull);
    });

    test('a refunded payment is never shown as confirmed', () {
      final result = RazorpayVerificationResult.fromData({
        'success': true,
        'status': 'refunded',
        'bookingConfirmed': false,
        'refundId': 'rfnd_123',
        'message': 'This booking could not be confirmed.',
      });

      expect(result.isConfirmed, isFalse);
      expect(result.isRefunded, isTrue);
      expect(result.isRefundPending, isFalse);
      expect(result.isRefund, isTrue);
      expect(result.refundId, 'rfnd_123');
    });

    test('a pending refund is treated like a refund', () {
      final result = RazorpayVerificationResult.fromData({
        'success': true,
        'status': 'refund_pending',
        'bookingConfirmed': false,
      });

      expect(result.isConfirmed, isFalse);
      expect(result.isRefundPending, isTrue);
      expect(result.isRefund, isTrue);
    });

    test('bookingConfirmed without verified status is not a confirmation', () {
      final result = RazorpayVerificationResult.fromData({
        'success': true,
        'status': 'pending',
        'bookingConfirmed': true,
      });

      expect(result.isConfirmed, isFalse);
    });

    test('an empty refund id is read as null', () {
      final result = RazorpayVerificationResult.fromData({
        'success': false,
        'status': 'verified',
        'invoiceId': '',
        'refundId': '',
      });

      expect(result.invoiceId, isNull);
      expect(result.refundId, isNull);
    });
  });

  group('the user model', () {
    test('reads the scheduled deletion', () {
      final deleteAfter = DateTime(2026, 2, 1);
      final user = UserModel.fromJson({
        'uid': 'u1',
        'name': 'Test',
        'email': 'test@example.com',
        'role': 'student',
        'createdAt': Timestamp.fromDate(DateTime(2026, 1, 1)),
        'updatedAt': Timestamp.fromDate(DateTime(2026, 1, 1)),
        'deletionScheduled': true,
        'deleteAfter': Timestamp.fromDate(deleteAfter),
      });

      expect(user.deletionScheduled, isTrue);
      expect(user.deleteAfter, isNotNull);
      expect(user.deleteAfter!.day, deleteAfter.day);
    });

    test('a user without the fields is not scheduled', () {
      final user = UserModel.fromJson({
        'uid': 'u1',
        'name': 'Test',
        'email': 'test@example.com',
        'role': 'student',
        'createdAt': Timestamp.fromDate(DateTime(2026, 1, 1)),
        'updatedAt': Timestamp.fromDate(DateTime(2026, 1, 1)),
      });

      expect(user.deletionScheduled, isFalse);
      expect(user.deleteAfter, isNull);
    });
  });
}

/// A functions service that must never be called.
class _NeverCalledFunctionsService extends FunctionsService {
  _NeverCalledFunctionsService() : super(_FakeFirebaseFunctions());
}

class _FakeFirebaseFunctions implements FirebaseFunctions {
  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnimplementedError('Functions are not available in the test');
}
