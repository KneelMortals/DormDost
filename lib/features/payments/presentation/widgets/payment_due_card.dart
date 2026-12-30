import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../../core/index.dart';
import '../../../../models/join_request_model.dart';
import 'platform_fee_sheet.dart';

/// Orders due payments so the request with the earliest deadline comes first.
///
/// A request without a deadline (only possible for a malformed legacy
/// document) is placed after every dated request instead of jumping to the
/// top with an epoch date.
List<JoinRequestModel> sortDuePayments(Iterable<JoinRequestModel> requests) {
  final sorted = List<JoinRequestModel>.of(requests);
  sorted.sort((a, b) {
    final aDeadline = a.paymentDeadline;
    final bDeadline = b.paymentDeadline;
    if (aDeadline == null && bDeadline == null) {
      return b.createdAt.compareTo(a.createdAt);
    }
    if (aDeadline == null) return 1;
    if (bDeadline == null) return -1;
    final byDeadline = aDeadline.compareTo(bDeadline);
    if (byDeadline != 0) return byDeadline;
    return b.createdAt.compareTo(a.createdAt);
  });
  return sorted;
}

/// Shows every booking whose platform fee is due for the current payer.
///
/// Every due request gets its own one-tap card. When a student (or owner) has
/// several accepted requests, all of them stay visible on the main screen —
/// the old card showed only the earliest one, so the other payments could be
/// missed until the 24-hour window expired.
class PaymentDueList extends StatelessWidget {
  final List<JoinRequestModel> requests;
  final bool ownerView;
  final String sheetTitle;
  final String detailsRoute;
  final VoidCallback? onPaymentChanged;

  const PaymentDueList({
    required this.requests,
    required this.sheetTitle,
    required this.detailsRoute,
    this.ownerView = false,
    this.onPaymentChanged,
    super.key,
  });

  @override
  Widget build(BuildContext context) {
    if (requests.isEmpty) return const SizedBox.shrink();
    final theme = Theme.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (requests.length > 1) ...[
          Row(
            children: [
              Icon(Icons.payments_outlined, color: theme.colorScheme.primary),
              const SizedBox(width: AppSpacing.sm),
              Expanded(
                child: Text(
                  '${requests.length} bookings awaiting payment',
                  style: theme.textTheme.titleMedium?.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: AppSpacing.xs),
          Text(
            'Confirm each booking before its payment window ends. The one '
            'with the earliest deadline is shown first.',
            style: theme.textTheme.bodySmall?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ),
          const SizedBox(height: AppSpacing.md),
        ],
        for (var i = 0; i < requests.length; i++) ...[
          if (i > 0) const SizedBox(height: AppSpacing.md),
          PaymentDueCard(
            key: ValueKey('payment-due-${requests[i].requestId}'),
            request: requests[i],
            ownerView: ownerView,
            sheetTitle: sheetTitle,
            detailsRoute: detailsRoute,
            onPaymentChanged: onPaymentChanged,
          ),
        ],
      ],
    );
  }
}

/// A prominent, one-tap payment reminder for one booking of the payer.
///
/// The owner's acceptance creates the payment obligation. Paying the
/// platform fee **is** the confirmation — the server activates the booking
/// as soon as Razorpay reports the payment — so the main screen of whichever
/// party pays shows a card for every booking that is awaiting payment.
class PaymentDueCard extends ConsumerStatefulWidget {
  /// The request whose platform fee is due from the current user.
  final JoinRequestModel request;

  /// Whether the current screen belongs to the room owner.
  final bool ownerView;

  /// Title of the payment sheet opened by the main button.
  final String sheetTitle;

  /// The request list where every due request can be inspected.
  final String detailsRoute;

  /// Called after the payment sheet closes so the caller can refresh the
  /// request stream (the card disappears once the booking is confirmed).
  final VoidCallback? onPaymentChanged;

  const PaymentDueCard({
    required this.request,
    required this.sheetTitle,
    required this.detailsRoute,
    this.ownerView = false,
    this.onPaymentChanged,
    super.key,
  });

  @override
  ConsumerState<PaymentDueCard> createState() => _PaymentDueCardState();
}

class _PaymentDueCardState extends ConsumerState<PaymentDueCard> {
  bool _busy = false;

  Future<void> _pay() async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      final outcome = await showPlatformFeeSheet(
        context,
        widget.request,
        title: widget.sheetTitle,
      );
      if (!mounted) return;
      widget.onPaymentChanged?.call();
      switch (outcome) {
        case PlatformFeeOutcome.confirmed:
          _showSnack('Payment received — the booking is confirmed.');
          break;
        case PlatformFeeOutcome.refunded:
          _showSnack(
            'This booking could not be confirmed, so the payment is being '
            'refunded.',
          );
          break;
        case PlatformFeeOutcome.dismissed:
          break;
      }
    } catch (error) {
      if (!mounted) return;
      _showSnack(readableAuthError(error), isError: true);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _showSnack(String message, {bool isError = false}) {
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(message),
        backgroundColor: isError ? Theme.of(context).colorScheme.error : null,
      ),
    );
  }

  /// Human-readable time left in the 24-hour payment window.
  String _deadlineLine(BuildContext context) {
    final deadline = widget.request.paymentDeadline;
    if (deadline == null) {
      return 'Complete the platform-fee payment to confirm this booking.';
    }
    final remaining = deadline.difference(DateTime.now());
    if (remaining.isNegative) {
      return 'The 24-hour payment window has ended. Complete the payment now '
          'or the request will be closed automatically.';
    }
    final hours = remaining.inHours;
    final minutes = remaining.inMinutes % 60;
    final left = hours > 0
        ? '${hours}h ${minutes}m'
        : minutes > 0
        ? '${minutes}m'
        : '${remaining.inSeconds}s';
    return 'Time left to pay: $left.';
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final request = widget.request;
    final fee = request.commissionAmount;
    final feeWaived = request.commissionPercentageAtJoin <= 0;
    final roomLabel = request.roomTitle.trim().isNotEmpty
        ? request.roomTitle.trim()
        : 'your request';
    final overdue = request.isPaymentOverdue(DateTime.now());

    final message = feeWaived
        ? widget.ownerView
              ? 'You accepted the request for $roomLabel. No platform fee is '
                    'due — confirm the booking to activate the room.'
              : 'The owner accepted your request for $roomLabel. No platform '
                    'fee is due — confirm the booking to activate the room.'
        : widget.ownerView
        ? 'You accepted the request for $roomLabel. Pay the '
              '${AppFormatters.formatCurrency(fee)} platform fee to confirm '
              'the booking.'
        : 'The owner accepted your request for $roomLabel. Pay the '
              '${AppFormatters.formatCurrency(fee)} platform fee to confirm '
              'your booking.';

    final buttonLabel = feeWaived
        ? 'Complete booking'
        : 'Pay ${AppFormatters.formatCurrency(fee)} now';

    return AppCard(
      margin: EdgeInsets.zero,
      color: theme.colorScheme.primaryContainer,
      border: Border.all(color: theme.colorScheme.primary, width: 1.5),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                Icons.payments_outlined,
                color: theme.colorScheme.onPrimaryContainer,
              ),
              const SizedBox(width: AppSpacing.sm),
              Expanded(
                child: Text(
                  'Platform fee due',
                  style: theme.textTheme.titleMedium?.copyWith(
                    color: theme.colorScheme.onPrimaryContainer,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: AppSpacing.xs),
          Text(
            message,
            style: theme.textTheme.bodyMedium?.copyWith(
              color: theme.colorScheme.onPrimaryContainer,
            ),
          ),
          const SizedBox(height: AppSpacing.xs),
          Text(
            _deadlineLine(context),
            style: theme.textTheme.bodySmall?.copyWith(
              color: overdue
                  ? theme.colorScheme.error
                  : theme.colorScheme.onPrimaryContainer.withValues(
                      alpha: 0.85,
                    ),
              fontWeight: FontWeight.w600,
            ),
          ),
          const SizedBox(height: AppSpacing.md),
          AppButton(
            label: buttonLabel,
            icon: const Icon(Icons.lock_open_outlined),
            isLoading: _busy,
            isFullWidth: true,
            onPressed: _busy ? null : _pay,
          ),
          const SizedBox(height: AppSpacing.xs),
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton.icon(
              onPressed: () => context.go(widget.detailsRoute),
              style: TextButton.styleFrom(
                foregroundColor: theme.colorScheme.onPrimaryContainer,
              ),
              icon: const Icon(Icons.receipt_long_outlined, size: 18),
              label: const Text('View request details'),
            ),
          ),
        ],
      ),
    );
  }
}
