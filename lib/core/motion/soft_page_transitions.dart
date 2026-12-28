import 'package:material_ui/material_ui.dart';

import 'motion.dart';

/// A gentle fade-and-rise transition for pushed pages.
///
/// The new page fades in while it settles up by a few pixels — quiet enough
/// that the content is the first thing the eye notices. When the system asks
/// for less movement, the page simply changes without moving.
///
/// iOS and macOS keep the platform transition (with its edge-swipe back
/// gesture); this builder is used for Android, web on desktop and Linux /
/// Windows.
class SoftPageTransitionsBuilder extends PageTransitionsBuilder {
  const SoftPageTransitionsBuilder();

  @override
  Widget buildTransitions<T>(
    PageRoute<T> route,
    BuildContext context,
    Animation<double> animation,
    Animation<double> secondaryAnimation,
    Widget child,
  ) {
    if (route.isFirst || !motionAllowed(context)) return child;

    final opacity = animation.drive(
      CurveTween(curve: const Interval(0, 0.72, curve: Curves.easeOut)),
    );
    final position = animation
        .drive(CurveTween(curve: softEase))
        .drive(Tween<Offset>(begin: const Offset(0, 0.035), end: Offset.zero));

    return FadeTransition(
      opacity: opacity,
      child: SlideTransition(position: position, child: child),
    );
  }
}
