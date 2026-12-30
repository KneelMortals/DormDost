import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../../core/index.dart';
import '../../../../../firebase/messaging/conversation_repository.dart';
import '../../../../../firebase/owner/owner_repository.dart';
import '../../../../../models/join_request_model.dart';
import '../../../messaging/presentation/providers/messaging_providers.dart';
import '../../../messaging/presentation/widgets/interaction_status_notice.dart';
import '../../../payments/presentation/widgets/platform_fee_sheet.dart';
import '../providers/owner_providers.dart';

class OwnerRequestsScreen extends ConsumerStatefulWidget {
  const OwnerRequestsScreen({super.key});

  @override
  ConsumerState<OwnerRequestsScreen> createState() =>
      _OwnerRequestsScreenState();
}

class _OwnerRequestsScreenState extends ConsumerState<OwnerRequestsScreen> {
  String? _busyRequestId;
  String? _busyAction;

  void _beginBusy(String requestId, String action) {
    setState(() {
      _busyRequestId = requestId;
      _busyAction = action;
    });
  }

  void _endBusy() {
    if (!mounted) return;
    setState(() {
      _busyRequestId = null;
      _busyAction = null;
    });
  }

  @override
  Widget build(BuildContext context) {
    final requestsAsync = ref.watch(myJoinRequestsProvider);

    return DefaultTabController(
      length: 3,
      child: Scaffold(
        appBar: AppBar(
          title: const Text('Requests'),
          bottom: TabBar(
            tabs: const [
              Tab(text: 'Pending'),
              Tab(text: 'Awaiting Payment'),
              Tab(text: 'All Requests'),
            ],
          ),
        ),
        body: requestsAsync.when(
          loading: () => const Center(child: CircularProgressIndicator()),
          error: (error, stackTrace) {
            // The reason is logged: the screen itself keeps a friendly
            // message, but a support request needs the real cause.
            AppLogger.error(
              'Could not load the join requests of the owner',
              error: error,
              stackTrace: stackTrace,
            );
            return Center(
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  Icon(
                    Icons.error_outline,
                    size: 64,
                    color: Theme.of(context).colorScheme.error,
                  ),
                  const SizedBox(height: AppSpacing.md),
                  const Text('Could not load requests'),
                  const SizedBox(height: AppSpacing.md),
                  TextButton(
                    onPressed: () => ref.invalidate(myJoinRequestsProvider),
                    child: const Text('Retry'),
                  ),
                ],
              ),
            );
          },
          data: (requests) {
            // The two tabs are built from their **own** lists. The old code
            // derived the list from `_tabIndex`, so after visiting "All
            // Requests" the "Pending" tab showed every request as well.
            final pending = requests
                .where((r) => r.status == JoinRequestStatus.pending)
                .toList();
            final awaitingPayment = requests
                .where((r) => r.isAwaitingPayment)
                .toList();

            return TabBarView(
              children: [
                _buildList(
                  pending,
                  'No Pending Requests',
                  'New join requests will show up here.',
                ),
                _buildList(
                  awaitingPayment,
                  'No Payments Due',
                  'Accepted requests waiting for the platform fee will show '
                      'up here.',
                ),
                _buildList(
                  requests,
                  'No Requests Yet',
                  'Requests from students will show up here.',
                ),
              ],
            );
          },
        ),
      ),
    );
  }

  Widget _buildList(
    List<JoinRequestModel> requests,
    String emptyTitle,
    String emptyMessage,
  ) {
    if (requests.isEmpty) {
      return EmptyState(
        icon: Icons.mail_outline,
        title: emptyTitle,
        message: emptyMessage,
      );
    }

    return RefreshIndicator(
      onRefresh: () async {
        // The indicator has to wait for the **new** data —
        // `invalidate` returns nothing, so the spinner
        // disappeared while the list was still loading.
        final _ = await ref.refresh(myJoinRequestsProvider.future);
      },
      child: ListView.builder(
        padding: const EdgeInsets.all(AppSpacing.md),
        itemCount: requests.length,
        itemBuilder: (context, index) {
          final request = requests[index];
          return Padding(
            padding: const EdgeInsets.only(bottom: AppSpacing.md),
            child: _JoinRequestCard(
              request: request,
              isBusy: _busyRequestId == request.requestId,
              busyAction: _busyRequestId == request.requestId
                  ? _busyAction
                  : null,
              onConfirm: () => _confirmRequest(request),
              onReject: () => _rejectRequest(request),
              onCancel: () => _cancelRequest(request),
              onPayFee: () => _payPlatformFee(request),
              onOpenRoom: () => context.push('/room/${request.roomId}'),
              onMessage: () => _openChat(request),
              onToggleBlock: (name, blockedByMe) =>
                  _toggleBlock(request, name, blockedByMe),
            ),
          );
        },
      ),
    );
  }

  Future<void> _confirmRequest(JoinRequestModel request) async {
    _beginBusy(request.requestId, 'approve');
    try {
      await ref.read(ownerRepositoryProvider).confirmRequest(request.requestId);
      if (!mounted) return;
      _showSnack(
        request.isOwnerPayer
            ? 'Request accepted — pay the platform fee to confirm the booking'
            : 'Request accepted — waiting for the student to pay the platform fee',
        isError: false,
      );
    } catch (e) {
      if (!mounted) return;
      _showSnack(readableAuthError(e), isError: true);
    } finally {
      _endBusy();
    }
  }

  Future<void> _rejectRequest(JoinRequestModel request) async {
    final reason = await showDialog<String>(
      context: context,
      builder: (context) => _RejectDialog(),
    );
    if (reason == null || !mounted) return;

    _beginBusy(request.requestId, 'reject');
    try {
      await ref
          .read(ownerRepositoryProvider)
          .rejectRequest(request.requestId, reason: reason);
      if (!mounted) return;
      _showSnack('Request declined', isError: false);
    } catch (e) {
      if (!mounted) return;
      _showSnack(readableAuthError(e), isError: true);
    } finally {
      _endBusy();
    }
  }

  /// Opens the verified conversation for this student and listing.
  Future<void> _openChat(JoinRequestModel request) async {
    _beginBusy(request.requestId, 'message');
    try {
      final opened = await ref
          .read(conversationRepositoryProvider)
          .openConversation(
            request.studentId,
            roomId: request.roomId,
            requestId: request.requestId,
          );
      if (!mounted) return;
      context.push(
        Uri(
          path: '/chat/${opened.conversationId}',
          queryParameters: {
            'peer': request.studentId,
            'room': request.roomId,
            'request': request.requestId,
          },
        ).toString(),
      );
    } catch (e) {
      if (!mounted) return;
      _showSnack(readableAuthError(e), isError: true);
    } finally {
      _endBusy();
    }
  }

  /// Blocks or unblocks the student on the other side of this request.
  Future<void> _toggleBlock(
    JoinRequestModel request,
    String studentName,
    bool blockedByMe,
  ) async {
    final shouldChange = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(
          blockedByMe ? 'Unblock $studentName?' : 'Block $studentName?',
        ),
        content: Text(
          blockedByMe
              ? 'You will be able to exchange messages and continue this '
                    'booking.'
              : 'You will not be able to exchange new messages or advance '
                    'this booking until you unblock $studentName.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: Text(blockedByMe ? 'Unblock' : 'Block'),
          ),
        ],
      ),
    );
    if (shouldChange != true || !mounted) return;

    _beginBusy(request.requestId, 'block');
    try {
      final repository = ref.read(conversationRepositoryProvider);
      if (blockedByMe) {
        await repository.unblockUser(request.studentId);
      } else {
        await repository.blockUser(
          request.studentId,
          requestId: request.requestId,
        );
      }
      if (!mounted) return;
      invalidateParticipantInteractionProviders(
        ref,
        conversationId: conversationIdForParticipants(
          request.studentId,
          request.ownerId,
        ),
        roomId: request.roomId,
        requestId: request.requestId,
      );
      ref.invalidate(myJoinRequestsProvider);
      _showSnack(
        blockedByMe
            ? '$studentName was unblocked.'
            : '$studentName was blocked.',
        isError: false,
      );
    } catch (e) {
      if (!mounted) return;
      _showSnack(readableAuthError(e), isError: true);
    } finally {
      _endBusy();
    }
  }

  void _showSnack(String message, {required bool isError}) {
    final theme = Theme.of(context);
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(message),
        backgroundColor: isError ? theme.colorScheme.error : null,
      ),
    );
  }

  /// The owner walks away from a booking they already approved.
  ///
  /// This is only possible while nothing was paid for the booking — the
  /// server refuses it otherwise. The student is told about it.
  Future<void> _cancelRequest(JoinRequestModel request) async {
    final reason = await CancellationReasonDialog.show(
      context,
      title: 'Cancel this request?',
      message:
          'The request will be closed and the student will be told that you '
          'cancelled it.',
      hint: 'Let the student know why',
      confirmLabel: 'Cancel request',
      dismissLabel: 'Keep request',
    );
    if (reason == null || !mounted) return;

    _beginBusy(request.requestId, 'cancel');
    try {
      await ref
          .read(ownerRepositoryProvider)
          .cancelRequest(request.requestId, reason: reason);
      if (!mounted) return;
      _showSnack('Request cancelled', isError: false);
    } catch (e) {
      if (!mounted) return;
      _showSnack(readableAuthError(e), isError: true);
    } finally {
      _endBusy();
    }
  }

  /// The owner pays the platform fee of a booking through Razorpay.
  ///
  /// The cut belongs to the **first** payment of a booking and is collected
  /// by the platform through Razorpay Checkout. Once it has been paid, every
  /// later payment goes straight from the student to the owner.
  Future<void> _payPlatformFee(JoinRequestModel request) async {
    _beginBusy(request.requestId, 'pay');
    try {
      final outcome = await showPlatformFeeSheet(
        context,
        request,
        title: 'Pay the DormDost platform fee',
      );
      if (!mounted) return;
      ref.invalidate(myJoinRequestsProvider);
      switch (outcome) {
        case PlatformFeeOutcome.confirmed:
          _showSnack(
            'Payment received — the booking is confirmed.',
            isError: false,
          );
          break;
        case PlatformFeeOutcome.refunded:
          _showSnack(
            'The booking could not be confirmed, so the payment is being '
            'refunded.',
            isError: false,
          );
          break;
        case PlatformFeeOutcome.dismissed:
          break;
      }
    } catch (e) {
      if (!mounted) return;
      _showSnack(readableAuthError(e), isError: true);
    } finally {
      _endBusy();
    }
  }
}

class _JoinRequestCard extends ConsumerWidget {
  final JoinRequestModel request;
  final bool isBusy;
  final String? busyAction;
  final VoidCallback onConfirm;
  final VoidCallback onReject;
  final VoidCallback onCancel;
  final VoidCallback onPayFee;
  final VoidCallback onOpenRoom;
  final VoidCallback onMessage;
  final void Function(String name, bool blockedByMe) onToggleBlock;

  const _JoinRequestCard({
    required this.request,
    required this.isBusy,
    this.busyAction,
    required this.onConfirm,
    required this.onReject,
    required this.onCancel,
    required this.onPayFee,
    required this.onOpenRoom,
    required this.onMessage,
    required this.onToggleBlock,
  });

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final theme = Theme.of(context);
    final isPending = request.status == JoinRequestStatus.pending;
    final detailsAsync = ref.watch(
      bookingInteractionDetailsProvider(request.requestId),
    );
    final details = detailsAsync.valueOrNull;
    // The server-resolved metadata is authoritative. The request fields are
    // only a fallback for the short time before the callable has answered;
    // they may contain an older name or title.
    final studentName = details?.studentName.trim().isNotEmpty == true
        ? details!.studentName.trim()
        : request.studentName.trim().isNotEmpty
        ? request.studentName.trim()
        : request.studentId;
    final roomTitle = details?.roomTitle.trim().isNotEmpty == true
        ? details!.roomTitle.trim()
        : request.roomTitle.trim().isNotEmpty
        ? request.roomTitle.trim()
        : request.roomId;
    final genderLabel = details?.studentGender.trim().isNotEmpty == true
        ? details!.studentGenderLabel
        : request.studentGenderLabel;
    final isBlocked = details?.isBlocked ?? false;
    final blockedByMe = details?.blockedByMe ?? false;
    final blockedMe = details?.blockedMe ?? false;
    // The server owns the current block state. Until it has answered, every
    // action which advances the interaction stays disabled. A refresh is
    // also a loading state: a previously cached value must not keep an
    // action enabled while the server is revalidating it.
    final interactionReady =
        details != null && !detailsAsync.isLoading && !detailsAsync.hasError;
    final progressionBlocked = !interactionReady || isBlocked;

    return AppCard(
      margin: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              AppAvatar(name: studentName, radius: 20),
              const SizedBox(width: AppSpacing.sm),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      studentName,
                      style: theme.textTheme.titleMedium,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    Text(
                      roomTitle,
                      style: theme.textTheme.bodySmall,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    Text(
                      'Gender: $genderLabel',
                      style: theme.textTheme.bodySmall,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    Text(
                      AppFormatters.formatRelativeTime(request.createdAt),
                      style: theme.textTheme.bodySmall,
                    ),
                  ],
                ),
              ),
              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: AppSpacing.sm,
                  vertical: AppSpacing.xs,
                ),
                decoration: BoxDecoration(
                  color: statusColors(
                    context,
                    joinRequestTone(request.status),
                  ).container,
                  borderRadius: BorderRadius.circular(AppBorderRadius.full),
                ),
                child: Text(
                  request.status.label,
                  style: theme.textTheme.labelSmall?.copyWith(
                    color: _statusColor(context, request.status),
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: AppSpacing.md),
          if (isBlocked) ...[
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(AppSpacing.sm),
              decoration: BoxDecoration(
                color: theme.colorScheme.errorContainer,
                borderRadius: BorderRadius.circular(AppBorderRadius.md),
              ),
              child: Text(
                blockedByMe && blockedMe
                    ? 'You and $studentName have blocked each other.'
                    : blockedByMe
                    ? 'You blocked $studentName. Unblock them to continue.'
                    : '$studentName blocked you. You can still decline or '
                          'cancel this request.',
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onErrorContainer,
                ),
              ),
            ),
            const SizedBox(height: AppSpacing.md),
          ],
          Text(
            'Rent at request: ${AppFormatters.formatCurrency(request.monthlyRentAtJoin)}/month',
            style: theme.textTheme.bodyMedium,
          ),
          const SizedBox(height: AppSpacing.xs),
          Text(
            request.platformCutTaken
                ? 'Platform fee: verified and settled — the rent is paid directly to you'
                : 'Platform fee: '
                      '${request.commissionPercentageAtJoin.toStringAsFixed(0)}% '
                      '(${AppFormatters.formatCurrency(request.commissionAmount)})'
                      ' — payer: '
                      '${request.platformFeePayer == 'owner' ? 'you' : 'the student'}',
            style: theme.textTheme.bodySmall,
          ),
          if (_canPayFee && request.platformFeePayer == 'owner') ...[
            const SizedBox(height: AppSpacing.xs),
            Text(
              request.commissionPercentageAtJoin <= 0
                  ? 'No platform fee is due — tap Complete booking to activate '
                        'the room.'
                  : 'Pay it once through Razorpay within 24 hours of '
                        'acceptance. The booking is confirmed automatically '
                        'once the payment is received.',
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ],
          const SizedBox(height: AppSpacing.md),
          _buildLifecycleNotice(context, theme),
          if (request.isCancelled && request.hasCancellationDetails) ...[
            const SizedBox(height: AppSpacing.sm),
            CancellationSummary(
              cancelledByRole: request.cancelledByRole,
              reason: request.cancellationReason,
            ),
          ],
          if (!interactionReady) ...[
            const SizedBox(height: AppSpacing.md),
            InteractionStatusNotice(
              isLoading: detailsAsync.isLoading,
              onRetry: () => ref.invalidate(
                bookingInteractionDetailsProvider(request.requestId),
              ),
            ),
          ],
          const SizedBox(height: AppSpacing.md),
          // The buttons are put in a `Wrap` and not in a `Row`: three
          // buttons side by side did not fit on a narrow phone, and the
          // labels ran into each other.
          Wrap(
            spacing: AppSpacing.sm,
            runSpacing: AppSpacing.sm,
            children: [
              _actionButton('View Room', onOpenRoom, ButtonType.secondary),
              _actionButton(
                'Message student',
                isBusy || progressionBlocked ? null : onMessage,
                ButtonType.secondary,
                action: 'message',
              ),
              if (blockedByMe)
                _actionButton(
                  'Unblock student',
                  isBusy || !interactionReady
                      ? null
                      : () => onToggleBlock(studentName, true),
                  ButtonType.primary,
                  action: 'block',
                )
              else if (!blockedMe)
                _actionButton(
                  'Block student',
                  isBusy || !interactionReady
                      ? null
                      : () => onToggleBlock(studentName, false),
                  ButtonType.danger,
                  action: 'block',
                ),
              if (isPending) ...[
                _actionButton(
                  'Decline',
                  isBusy ? null : onReject,
                  ButtonType.danger,
                  action: 'reject',
                ),
                _actionButton(
                  'Approve',
                  isBusy || progressionBlocked ? null : onConfirm,
                  ButtonType.primary,
                  action: 'approve',
                ),
              ],
              if (_canPayFee) ...[
                _actionButton(
                  request.commissionPercentageAtJoin <= 0
                      ? 'Complete booking'
                      : request.advancePaymentStatus == null
                      ? 'Pay platform fee'
                      : 'Complete payment',
                  isBusy || progressionBlocked ? null : onPayFee,
                  ButtonType.primary,
                  action: 'pay',
                ),
              ] else if (_canShowFeeDetails) ...[
                // The student settles the fee for this booking — the owner
                // still gets the payment screen, so the amount and the
                // state of the payment are visible on both sides.
                _actionButton(
                  'Payment details',
                  isBusy || progressionBlocked ? null : onPayFee,
                  ButtonType.secondary,
                  action: 'pay',
                ),
              ],
            ],
          ),
          // The owner may also walk away from a request they already
          // accepted — as long as nothing was paid for it yet.
          //
          // That cannot be undone, so the button is not pressed but
          // **held**: a line fills up while the finger rests on it, and
          // the request is only cancelled when the line is full.
          if (_canCancel) ...[
            const SizedBox(height: AppSpacing.sm),
            HoldToConfirmButton(
              label: 'Hold to cancel the request',
              icon: Icons.close,
              destructive: true,
              onConfirmed: isBusy ? null : onCancel,
              semanticHint: 'Press and hold to cancel this request',
            ),
          ],
        ],
      ),
    );
  }

  /// Explains the next step without treating an accepted or submitted
  /// request as an active booking.
  Widget _buildLifecycleNotice(BuildContext context, ThemeData theme) {
    final paymentStatus = request.advancePaymentStatus;
    final paymentVerified =
        request.advancePaid || paymentStatus == PaymentStatus.verified;

    late final IconData icon;
    late final Color color;
    late final String title;
    late String subtitle;

    switch (request.status) {
      case JoinRequestStatus.pending:
        icon = Icons.schedule;
        color = statusColors(context, StatusTone.warning).accent;
        title = 'Waiting for your approval';
        subtitle =
            'Approve the request next. The platform fee becomes payable as '
            'soon as you accept, and paying it confirms the booking.';
        break;
      case JoinRequestStatus.ownerConfirmed:
      case JoinRequestStatus.studentConfirmed:
        if (paymentStatus == PaymentStatus.pending) {
          icon = Icons.hourglass_top;
          color = statusColors(context, StatusTone.info).accent;
          title = 'Platform fee payment pending';
          subtitle = request.platformFeePayer == 'owner'
              ? 'Complete the Razorpay checkout to confirm the booking.'
              : 'The student has started the platform fee payment. The booking '
                    'is confirmed automatically as soon as the payment is '
                    'received.';
        } else if (paymentStatus == PaymentStatus.failed) {
          icon = Icons.error_outline;
          color = statusColors(context, StatusTone.danger).accent;
          title = 'Platform fee payment failed';
          subtitle = request.platformFeePayer == 'owner'
              ? 'Your last payment attempt did not go through. Tap Complete '
                    'payment to try again with Razorpay.'
              : 'The student\'s last payment attempt did not go through. They '
                    'can retry the payment.';
        } else if (paymentStatus == PaymentStatus.refunded) {
          icon = Icons.assignment_return_outlined;
          color = statusColors(context, StatusTone.danger).accent;
          title = 'Platform fee payment refunded';
          subtitle =
              'The payment could not be applied to a booking and was refunded '
              'to the original payment method.';
        } else if (paymentStatus == PaymentStatus.submitted) {
          icon = Icons.info_outline;
          color = statusColors(context, StatusTone.info).accent;
          title = 'Legacy payment record';
          subtitle =
              'This request carries a payment record from the previous manual '
              'payment flow. New payments are confirmed automatically by '
              'Razorpay.';
        } else if (paymentStatus == PaymentStatus.rejected) {
          icon = Icons.error_outline;
          color = statusColors(context, StatusTone.danger).accent;
          title = 'Platform fee payment not completed';
          subtitle = request.platformFeePayer == 'owner'
              ? 'Tap Complete payment to retry the platform fee payment through '
                    'Razorpay.'
              : 'The student can retry the platform fee payment through '
                    'Razorpay.';
        } else if (paymentVerified) {
          icon = Icons.verified;
          color = statusColors(context, StatusTone.success).accent;
          title = 'Platform fee received';
          subtitle =
              'The payment was received and the booking is confirmed and '
              'active.';
        } else {
          icon = Icons.check_circle_outline;
          color = statusColors(
            context,
            request.isOwnerPayer ? StatusTone.warning : StatusTone.info,
          ).accent;
          final feeWaived = request.commissionPercentageAtJoin <= 0;
          final feeLabel = AppFormatters.formatCurrency(
            request.commissionAmount,
          );
          if (request.isOwnerPayer) {
            title = feeWaived
                ? 'Owner accepted — complete the booking'
                : 'Platform fee due — confirm the booking';
            subtitle = feeWaived
                ? 'No platform fee is due — tap Complete booking to activate '
                      'the room.'
                : 'Pay the $feeLabel platform fee through Razorpay within 24 '
                      'hours of acceptance to confirm the booking. It is '
                      'confirmed automatically once the payment is received.';
          } else {
            title = feeWaived
                ? 'Accepted — waiting for the student to complete the booking'
                : 'Accepted — waiting for the student to pay';
            subtitle = feeWaived
                ? 'No platform fee is due. The booking activates once the '
                      'student completes it.'
                : 'The student pays the $feeLabel platform fee through '
                      'Razorpay within 24 hours of acceptance. The booking is '
                      'confirmed automatically once the payment is received.';
          }
        }
        break;
      case JoinRequestStatus.adminReviewed:
        icon = Icons.task_alt;
        color = statusColors(context, StatusTone.highlight).accent;
        title = paymentVerified
            ? 'Platform fee received — booking confirmed'
            : 'Booking confirmed';
        subtitle =
            'The room is active and confirmed for the student. The rent is '
            'settled directly between you and the student.';
        break;
      case JoinRequestStatus.rejected:
        icon = Icons.cancel_outlined;
        color = statusColors(context, StatusTone.neutral).accent;
        title = 'Request declined';
        subtitle = 'This request is closed and no longer needs a payment.';
        break;
      case JoinRequestStatus.cancelled:
        if (paymentVerified || request.platformCutTaken) {
          icon = Icons.event_busy_outlined;
          color = statusColors(context, StatusTone.highlight).accent;
          title = 'Booking ended — payment history retained';
          subtitle =
              'This booking is no longer active. Payment and invoice history '
              'remain unchanged; no refund is implied.';
        } else {
          icon = Icons.cancel_outlined;
          color = statusColors(context, StatusTone.neutral).accent;
          title = 'Request cancelled';
          subtitle = 'This request is closed and no longer needs a payment.';
        }
        break;
      case JoinRequestStatus.autoClosed:
        icon = Icons.event_busy_outlined;
        color = statusColors(context, StatusTone.neutral).accent;
        title = request.autoCloseReason == 'roomTaken'
            ? 'Request auto-closed — room taken'
            : 'Request auto-closed — payment window expired';
        subtitle = request.autoCloseReason == 'roomTaken'
            ? 'Another student paid for this room first, so this request was '
                  'closed automatically. No platform fee is due.'
            : 'The platform fee was not paid within 24 hours of your '
                  'acceptance, so this request was closed automatically. No '
                  'platform fee is due.';
        if (paymentStatus == PaymentStatus.pending ||
            paymentStatus == PaymentStatus.failed) {
          subtitle += ' Any completed payment is refunded automatically.';
        }
        break;
    }

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(AppSpacing.md),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(AppBorderRadius.md),
        border: Border.all(color: color.withValues(alpha: 0.25)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, size: 20, color: color),
          const SizedBox(width: AppSpacing.sm),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  title,
                  style: theme.textTheme.labelLarge?.copyWith(color: color),
                ),
                const SizedBox(height: 2),
                Text(subtitle, style: theme.textTheme.bodySmall),
              ],
            ),
          ),
        ],
      ),
    );
  }

  /// Whether the owner may still walk away from this booking.
  ///
  /// The acceptance alone is not a payment — the booking can be walked away
  /// from as long as **nothing** was paid for it. The server makes the very
  /// same check.
  ///
  /// The button is only offered for a booking the owner has **accepted**:
  /// for a request that is still pending the owner has "Approve" and
  /// "Decline" — and cancelling it would be the same thing as declining it,
  /// only with a confusing label.
  bool get _canCancel => request.canBeCancelled && request.isOwnerAccepted;

  /// Whether the owner has to settle the platform fee for this request.
  ///
  /// The cut belongs to the **first** payment of a booking and is paid
  /// once through Razorpay — afterwards the rent goes straight from the
  /// student to the owner. Pending, failed and refunded attempts keep the
  /// action available so the owner can retry.
  bool get _canPayFee => request.isAwaitingPayment && request.isOwnerPayer;

  /// Whether the payment sheet can be opened for this request.
  ///
  /// The sheet is available on **both** sides of a payable request: the owner
  /// sees who settles the fee and how much it is, even when the student is
  /// the one who has to pay it. It opens right after the owner accepted the
  /// request — paying is the confirmation, there is no separate student
  /// confirmation step any more.
  bool get _canShowFeeDetails => request.isAwaitingPayment;

  /// One button of the action row.
  ///
  /// The pressed action shows its progress ring while the backend verifies
  /// the transition, so an approval or decline never looks stuck.
  Widget _actionButton(
    String label,
    VoidCallback? onPressed,
    ButtonType type, {
    String? action,
  }) {
    return SizedBox(
      width: 150,
      child: AppButton(
        label: label,
        onPressed: onPressed,
        isLoading: isBusy && action != null && busyAction == action,
        isFullWidth: true,
        type: type,
      ),
    );
  }

  Color _statusColor(BuildContext context, JoinRequestStatus status) =>
      statusColors(context, joinRequestTone(status)).onAccent;
}

class _RejectDialog extends StatefulWidget {
  @override
  State<_RejectDialog> createState() => _RejectDialogState();
}

class _RejectDialogState extends State<_RejectDialog> {
  final _reasonController = TextEditingController();

  @override
  void dispose() {
    _reasonController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: const Text('Decline request'),
      content: TextField(
        controller: _reasonController,
        maxLines: 3,
        decoration: const InputDecoration(
          labelText: 'Reason (optional)',
          hintText: 'Let the student know why',
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: const Text('Cancel'),
        ),
        FilledButton(
          onPressed: () =>
              Navigator.pop(context, _reasonController.text.trim()),
          child: const Text('Decline'),
        ),
      ],
    );
  }
}
