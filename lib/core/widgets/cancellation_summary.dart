import 'package:material_ui/material_ui.dart';

import '../theme/app_theme.dart';

/// Shows who cancelled a booking and the reason they gave.
///
/// Shared by the student, owner and administrator request cards so the reason
/// is not hidden inside a notification or the Firestore document.
class CancellationSummary extends StatelessWidget {
  final String? cancelledByRole;
  final String? reason;

  const CancellationSummary({super.key, this.cancelledByRole, this.reason});

  /// A human-readable label for the role stored in `cancelledByRole`.
  static String actorLabel(String? role) {
    switch (role?.trim().toLowerCase()) {
      case 'admin':
        return 'Cancelled by DormDost admin';
      case 'owner':
        return 'Cancelled by the room owner';
      case 'student':
        return 'Cancelled by the student';
      default:
        return '';
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final cleanReason = reason?.trim() ?? '';
    final actor = actorLabel(cancelledByRole);
    if (cleanReason.isEmpty && actor.isEmpty) {
      return const SizedBox.shrink();
    }

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(AppSpacing.sm + 4),
      decoration: BoxDecoration(
        color: scheme.surfaceContainerHighest.withValues(alpha: 0.55),
        borderRadius: BorderRadius.circular(AppBorderRadius.md),
        border: Border.all(
          color: scheme.outlineVariant.withValues(alpha: 0.75),
        ),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(
            Icons.info_outline_rounded,
            size: 18,
            color: scheme.onSurfaceVariant,
          ),
          const SizedBox(width: AppSpacing.sm),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  actor.isEmpty ? 'Cancellation reason' : actor,
                  style: theme.textTheme.labelMedium?.copyWith(
                    fontWeight: FontWeight.w700,
                    color: scheme.onSurface,
                  ),
                ),
                if (cleanReason.isNotEmpty) ...[
                  const SizedBox(height: 2),
                  Text(
                    cleanReason,
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: scheme.onSurfaceVariant,
                      height: 1.35,
                    ),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}
