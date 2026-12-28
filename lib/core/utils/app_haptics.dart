import 'package:flutter/services.dart';

/// The small, quiet haptic cues of the app.
///
/// Every call is fail-safe: a device without a vibration motor, a browser
/// without the vibration API and a widget test without a platform channel all
/// simply ignore the request. The cues are only ever a hint that something
/// reacted — the action itself never waits for them.
class AppHaptics {
  const AppHaptics._();

  /// A light tap on a card, a row or a tile.
  static void tap() => _play(HapticFeedback.lightImpact);

  /// A tick while moving between tabs, chips or options.
  static void select() => _play(HapticFeedback.selectionClick);

  /// A soft double-tick when something was saved or completed.
  static void success() => _play(HapticFeedback.mediumImpact);

  static void _play(Future<void> Function() feedback) {
    try {
      feedback().ignore();
    } catch (_) {
      // Haptics are a nicety; they must never break the interaction.
    }
  }
}
