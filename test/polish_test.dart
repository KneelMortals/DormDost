import 'dart:io';

import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'package:dormdost/core/index.dart';

void main() {
  group('the greeting on the home screen', () {
    test('follows the time of day', () {
      expect(greetingForTime(DateTime(2026, 1, 1, 0)), 'Good morning');
      expect(greetingForTime(DateTime(2026, 1, 1, 11, 59)), 'Good morning');
      expect(greetingForTime(DateTime(2026, 1, 1, 12)), 'Good afternoon');
      expect(greetingForTime(DateTime(2026, 1, 1, 16, 59)), 'Good afternoon');
      expect(greetingForTime(DateTime(2026, 1, 1, 17)), 'Good evening');
    });

    test('uses only the first name, and welcomes a nameless visitor', () {
      expect(firstNameOf('  Aarav   Sharma '), 'Aarav');
      expect(firstNameOf(''), '');
      expect(firstNameOf(null), '');
      expect(
        homeGreeting(DateTime(2026, 1, 1, 9), 'Aarav Sharma'),
        'Good morning, Aarav',
      );
      expect(
        homeGreeting(DateTime(2026, 1, 1, 9), '   '),
        'Welcome to DormDost',
      );
      expect(
        homeGreeting(DateTime(2026, 1, 1, 9), null),
        'Welcome to DormDost',
      );
    });
  });

  group('the feel of the interface', () {
    test('pushed pages use the soft transition outside iOS and macOS', () {
      final theme = buildAppTheme(Brightness.light);
      final builders = theme.pageTransitionsTheme.builders;
      expect(
        builders[TargetPlatform.android],
        isA<SoftPageTransitionsBuilder>(),
      );
      expect(
        builders[TargetPlatform.fuchsia],
        isA<SoftPageTransitionsBuilder>(),
      );
      expect(builders[TargetPlatform.linux], isA<SoftPageTransitionsBuilder>());
      expect(
        builders[TargetPlatform.windows],
        isA<SoftPageTransitionsBuilder>(),
      );
      expect(
        builders[TargetPlatform.iOS],
        isNot(isA<SoftPageTransitionsBuilder>()),
      );
      expect(
        builders[TargetPlatform.macOS],
        isNot(isA<SoftPageTransitionsBuilder>()),
      );
      expect(theme.cardTheme.clipBehavior, Clip.antiAlias);
    });

    test('the scroll behavior lets a mouse drag the lists', () {
      const behavior = AppScrollBehavior();
      expect(behavior.dragDevices, contains(PointerDeviceKind.mouse));
      expect(behavior.dragDevices, contains(PointerDeviceKind.touch));
      expect(behavior.dragDevices, contains(PointerDeviceKind.trackpad));
    });

    testWidgets('a mouse drag scrolls a list', (tester) async {
      final controller = ScrollController();
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        MaterialApp(
          scrollBehavior: const AppScrollBehavior(),
          home: Scaffold(
            body: SizedBox(
              height: 200,
              child: ListView.builder(
                controller: controller,
                itemCount: 20,
                itemBuilder: (context, index) =>
                    SizedBox(height: 60, child: Text('Item $index')),
              ),
            ),
          ),
        ),
      );

      final gesture = await tester.startGesture(
        tester.getCenter(find.byType(ListView)),
        kind: PointerDeviceKind.mouse,
      );
      await gesture.moveBy(const Offset(0, -120));
      await tester.pump();
      await gesture.up();
      await tester.pumpAndSettle();

      expect(controller.offset, greaterThan(0));
    });

    test('the haptics are safe without a vibration motor', () {
      expect(() => AppHaptics.tap(), returnsNormally);
      expect(() => AppHaptics.select(), returnsNormally);
      expect(() => AppHaptics.success(), returnsNormally);
    });
  });

  group('the cards and their images', () {
    testWidgets('a tappable card paints its ripple above its surface', (
      tester,
    ) async {
      var taps = 0;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: AppCard(
              onTap: () => taps++,
              child: const Text('Open the room'),
            ),
          ),
        ),
      );

      final inkWell = find.byType(InkWell);
      expect(inkWell, findsOneWidget);
      final materials = tester.widgetList<Material>(
        find.ancestor(of: inkWell, matching: find.byType(Material)),
      );
      expect(
        materials.any(
          (material) =>
              material.clipBehavior == Clip.antiAlias && material.color != null,
        ),
        isTrue,
      );

      await tester.tap(find.text('Open the room'));
      await tester.pumpAndSettle();
      expect(taps, 1);
    });

    testWidgets('a room without a photo shows a quiet placeholder', (
      tester,
    ) async {
      await tester.pumpWidget(
        const MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 200,
              height: 120,
              child: AppImage(imageUrl: null),
            ),
          ),
        ),
      );

      expect(find.byType(CachedNetworkImage), findsNothing);
      expect(find.byIcon(Icons.image_outlined), findsOneWidget);
    });
  });

  group('the skeleton loaders', () {
    testWidgets('the skeleton hands the screen over to the content', (
      tester,
    ) async {
      Widget build({required bool loading}) {
        return MaterialApp(
          home: Scaffold(
            body: SkeletonCrossfade(
              loading: loading,
              skeleton: const RoomListSkeleton(count: 1),
              child: const Text('Rooms are here'),
            ),
          ),
        );
      }

      await tester.pumpWidget(build(loading: true));
      expect(find.byType(RoomCardSkeleton), findsOneWidget);
      expect(find.text('Rooms are here'), findsNothing);

      await tester.pumpWidget(build(loading: false));
      await tester.pumpAndSettle();

      expect(find.text('Rooms are here'), findsOneWidget);
      expect(find.byType(RoomCardSkeleton), findsNothing);
    });
  });

  test('the web loader animates gently and respects reduced motion', () async {
    final html = await File('web/index.html').readAsString();
    expect(html, contains('prefers-reduced-motion: reduce'));
    expect(html, contains('dormdost-breathe'));
    expect(html, contains('dormdost-sweep'));
  });
}
