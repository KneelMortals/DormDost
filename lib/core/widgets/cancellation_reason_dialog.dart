import 'package:material_ui/material_ui.dart';

import '../theme/app_theme.dart';

/// Asks for confirmation before cancelling a booking request and captures an
/// optional reason.
///
/// The dialog owns its text controller, so every open/close cycle disposes it
/// cleanly. It returns the trimmed reason when the user confirms, or `null`
/// when the dialog is dismissed without cancelling.
class CancellationReasonDialog extends StatefulWidget {
  final String title;
  final String message;
  final String hint;
  final String confirmLabel;
  final String dismissLabel;
  final String reasonLabel;
  final int maxLength;
  final int maxLines;
  final Key? reasonFieldKey;
  final Key? confirmButtonKey;
  final IconData icon;

  const CancellationReasonDialog({
    super.key,
    required this.title,
    required this.message,
    required this.hint,
    this.confirmLabel = 'Cancel request',
    this.dismissLabel = 'Keep it',
    this.reasonLabel = 'Reason (optional)',
    this.maxLength = 300,
    this.maxLines = 3,
    this.reasonFieldKey,
    this.confirmButtonKey,
    this.icon = Icons.event_busy_rounded,
  });

  /// Shows the dialog and returns the optional reason, or `null` if dismissed.
  static Future<String?> show(
    BuildContext context, {
    required String title,
    required String message,
    required String hint,
    String confirmLabel = 'Cancel request',
    String dismissLabel = 'Keep it',
    String reasonLabel = 'Reason (optional)',
    int maxLength = 300,
    int maxLines = 3,
    Key? reasonFieldKey,
    Key? confirmButtonKey,
    IconData icon = Icons.event_busy_rounded,
  }) {
    return showDialog<String>(
      context: context,
      builder: (_) => CancellationReasonDialog(
        title: title,
        message: message,
        hint: hint,
        confirmLabel: confirmLabel,
        dismissLabel: dismissLabel,
        reasonLabel: reasonLabel,
        maxLength: maxLength,
        maxLines: maxLines,
        reasonFieldKey: reasonFieldKey,
        confirmButtonKey: confirmButtonKey,
        icon: icon,
      ),
    );
  }

  @override
  State<CancellationReasonDialog> createState() =>
      _CancellationReasonDialogState();
}

class _CancellationReasonDialogState extends State<CancellationReasonDialog> {
  final TextEditingController _reasonController = TextEditingController();

  @override
  void dispose() {
    _reasonController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;

    return AlertDialog(
      scrollable: true,
      insetPadding: const EdgeInsets.symmetric(
        horizontal: AppSpacing.lg,
        vertical: AppSpacing.lg,
      ),
      titlePadding: const EdgeInsets.fromLTRB(24, 24, 24, 0),
      contentPadding: const EdgeInsets.fromLTRB(24, 16, 24, 8),
      actionsPadding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
      title: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            width: 44,
            height: 44,
            decoration: BoxDecoration(
              color: scheme.errorContainer.withValues(alpha: 0.7),
              shape: BoxShape.circle,
            ),
            child: Icon(widget.icon, color: scheme.error, size: 22),
          ),
          const SizedBox(width: AppSpacing.sm + 4),
          Expanded(
            child: Padding(
              padding: const EdgeInsets.only(top: AppSpacing.xs),
              child: Text(
                widget.title,
                style: theme.textTheme.titleLarge?.copyWith(
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
          ),
        ],
      ),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            widget.message,
            style: theme.textTheme.bodyMedium?.copyWith(
              color: scheme.onSurfaceVariant,
              height: 1.4,
            ),
          ),
          const SizedBox(height: AppSpacing.md),
          TextField(
            key: widget.reasonFieldKey,
            controller: _reasonController,
            maxLines: widget.maxLines,
            minLines: 2,
            maxLength: widget.maxLength,
            textCapitalization: TextCapitalization.sentences,
            textInputAction: TextInputAction.newline,
            decoration: InputDecoration(
              labelText: widget.reasonLabel,
              hintText: widget.hint,
              alignLabelWithHint: true,
              prefixIcon: const Padding(
                padding: EdgeInsets.only(bottom: 32),
                child: Icon(Icons.edit_note_rounded),
              ),
            ),
          ),
        ],
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(widget.dismissLabel),
        ),
        FilledButton(
          key: widget.confirmButtonKey,
          onPressed: () =>
              Navigator.of(context).pop(_reasonController.text.trim()),
          style: FilledButton.styleFrom(
            backgroundColor: scheme.error,
            foregroundColor: scheme.onError,
            padding: const EdgeInsets.symmetric(
              horizontal: AppSpacing.lg,
              vertical: AppSpacing.md,
            ),
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(AppBorderRadius.md),
            ),
          ),
          child: Text(widget.confirmLabel),
        ),
      ],
    );
  }
}
