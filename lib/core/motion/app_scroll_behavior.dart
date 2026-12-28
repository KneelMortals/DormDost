import 'package:flutter/gestures.dart';
import 'package:material_ui/material_ui.dart';

import 'motion.dart';

/// The scrolling feel of DormDost.
///
/// On phones the lists get the soft bounce of iOS instead of a hard stop at
/// the end; when the system asks for less movement the bounce is dropped.
/// On the web and on desktop the mouse may **drag** the lists (the default
/// only lets the wheel scroll), which is what makes a web app feel like an
/// app rather than a page.
class AppScrollBehavior extends MaterialScrollBehavior {
  const AppScrollBehavior();

  @override
  Set<PointerDeviceKind> get dragDevices => const {
    PointerDeviceKind.touch,
    PointerDeviceKind.mouse,
    PointerDeviceKind.stylus,
    PointerDeviceKind.invertedStylus,
    PointerDeviceKind.trackpad,
    PointerDeviceKind.unknown,
  };

  @override
  ScrollPhysics getScrollPhysics(BuildContext context) {
    switch (Theme.of(context).platform) {
      case TargetPlatform.android:
      case TargetPlatform.iOS:
      case TargetPlatform.macOS:
        if (!motionAllowed(context)) {
          return const ClampingScrollPhysics(
            parent: AlwaysScrollableScrollPhysics(),
          );
        }
        return const BouncingScrollPhysics(
          parent: AlwaysScrollableScrollPhysics(),
        );
      case TargetPlatform.fuchsia:
      case TargetPlatform.linux:
      case TargetPlatform.windows:
        return super.getScrollPhysics(context);
    }
  }
}
