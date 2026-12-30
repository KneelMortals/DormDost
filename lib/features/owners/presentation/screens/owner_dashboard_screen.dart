import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../../core/index.dart';
import '../../../../../firebase/owner/owner_repository.dart';
import '../../../../../models/join_request_model.dart';
import '../../../messaging/presentation/providers/messaging_providers.dart';
import '../../../notifications/presentation/widgets/notification_bell.dart';
import '../../../messaging/presentation/widgets/messages_button.dart';
import '../../../payments/presentation/widgets/payment_due_card.dart';
import '../providers/owner_providers.dart';

class OwnerDashboardScreen extends ConsumerWidget {
  const OwnerDashboardScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final stats = ref.watch(ownerStatsProvider);
    final requestsAsync = ref.watch(myJoinRequestsProvider);
    final requests = requestsAsync.valueOrNull ?? const <JoinRequestModel>[];

    // Accepted requests whose platform fee the owner has to pay. Paying is
    // the confirmation. Every due request gets its own one-tap card on the
    // dashboard (earliest deadline first), so accepting several rooms never
    // hides a payment from the owner.
    final duePayments = sortDuePayments(
      requests.where(
        (request) => request.isAwaitingPayment && request.isOwnerPayer,
      ),
    );

    return Scaffold(
      appBar: AppBar(
        title: const Text('Dashboard'),
        actions: const [
          NotificationBell(),
          // The messages of the owner: the chats with the students and the
          // thread of the support team.
          MessagesButton(route: '/owner/messages'),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: () async {
          ref.invalidate(myRoomsProvider);
          ref.invalidate(myJoinRequestsProvider);
          ref.invalidate(myInvoicesProvider);
        },
        child: ListView(
          padding: const EdgeInsets.all(AppSpacing.md),
          children: [
            if (duePayments.isNotEmpty) ...[
              PaymentDueList(
                requests: duePayments,
                ownerView: true,
                sheetTitle: 'Pay the DormDost platform fee',
                detailsRoute: '/owner/requests',
                onPaymentChanged: () => ref.invalidate(myJoinRequestsProvider),
              ),
              const SizedBox(height: AppSpacing.lg),
            ],
            _buildStatsGrid(context, stats),
            const SizedBox(height: AppSpacing.lg),
            _buildRequestsSection(context, requestsAsync),
            const SizedBox(height: AppSpacing.lg),
            _buildQuickActions(context),
          ],
        ),
      ),
    );
  }

  Widget _buildStatsGrid(BuildContext context, OwnerStats stats) {
    final cards = [
      ('Total Rooms', '${stats.totalRooms}', Icons.apartment),
      ('Homes', '${stats.totalHomes}', Icons.home_work_outlined),
      ('Available', '${stats.availableRooms}', Icons.check_circle),
      ('Occupied', '${stats.occupiedRooms}', Icons.lock_outline),
      ('Pending Requests', '${stats.pendingRequests}', Icons.pending),
      ('Awaiting Payment', '${stats.awaitingPayment}', Icons.receipt),
    ];

    // -------------------------------------------------------------------
    // The height is given as a fixed extent instead of an aspect ratio.
    //
    // With `childAspectRatio: 1.5` the tile was only ~104 px high on a
    // normal phone, while its content (icon + a big number + a two-word
    // label) needs ~120 px — the card overflowed and the number was drawn
    // on top of the label. A fixed extent gives every tile the same, ample
    // room, and the cards below make sure the content adapts anyway.
    //
    // The extent is 150 px: the tallest card is the one with a **two
    // line** label ("Pending Requests", "Awaiting Payment"). With 132 px
    // those cards overflowed by six pixels and the yellow-and-black
    // overflow stripes were shown on the phone.
    // -------------------------------------------------------------------
    return GridView.count(
      shrinkWrap: true,
      physics: const NeverScrollableScrollPhysics(),
      crossAxisCount: 2,
      crossAxisSpacing: AppSpacing.md,
      mainAxisSpacing: AppSpacing.md,
      mainAxisExtent: 150,
      children: cards
          .map(
            (card) => _StatCard(title: card.$1, value: card.$2, icon: card.$3),
          )
          .toList(),
    );
  }

  Widget _buildQuickActions(BuildContext context) {
    final actions = [
      ('Add Room', Icons.add, () => context.push('/owner/rooms/create')),
      ('View Requests', Icons.mail, () => context.go('/owner/requests')),
      ('View Invoices', Icons.receipt, () => context.go('/owner/invoices')),
      ('Edit Profile', Icons.person, () => context.go('/owner/profile')),
    ];

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text('Quick Actions', style: Theme.of(context).textTheme.titleLarge),
        const SizedBox(height: AppSpacing.md),
        Wrap(
          spacing: AppSpacing.md,
          runSpacing: AppSpacing.md,
          children: actions
              .map(
                (action) => MagneticButton(
                  child: _ActionCard(
                    title: action.$1,
                    icon: action.$2,
                    onTap: action.$3,
                  ),
                ),
              )
              .toList(),
        ),
      ],
    );
  }

  /// Every student request with the room, the student's name and gender,
  /// the status and the rent.
  ///
  /// The old "Recent Activity" list only showed five anonymous events, so an
  /// owner with several rooms could miss who asked for which room. The full
  /// list stays on the dashboard; the Requests screen keeps the actions
  /// (approve, decline, pay, message).
  Widget _buildRequestsSection(
    BuildContext context,
    AsyncValue<List<JoinRequestModel>> requestsAsync,
  ) {
    final theme = Theme.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Expanded(
              child: Text(
                'Student Requests',
                style: theme.textTheme.titleLarge,
              ),
            ),
            TextButton(
              onPressed: () => context.go('/owner/requests'),
              child: const Text('View all'),
            ),
          ],
        ),
        const SizedBox(height: AppSpacing.sm),
        requestsAsync.when(
          loading: () => const Center(child: CircularProgressIndicator()),
          error: (error, _) => const Text('Could not load requests'),
          data: (requests) {
            if (requests.isEmpty) {
              return const Text('No requests yet.');
            }
            return Card(
              margin: EdgeInsets.zero,
              child: Column(
                children: [
                  for (var i = 0; i < requests.length; i++) ...[
                    if (i > 0) const Divider(height: 1),
                    _OwnerRequestTile(request: requests[i]),
                  ],
                ],
              ),
            );
          },
        ),
      ],
    );
  }
}

class _StatCard extends StatelessWidget {
  final String title;
  final String value;
  final IconData icon;

  const _StatCard({
    required this.title,
    required this.value,
    required this.icon,
  });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(AppSpacing.md),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [
            Icon(icon, color: theme.colorScheme.primary, size: 24),
            const SizedBox(height: AppSpacing.sm),
            // The column of the number and the label is **flexible**: when
            // the label needs two lines the column gets smaller instead of
            // overflowing the card.
            Flexible(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  // The number shrinks instead of overflowing when it is very
                  // large (a lot of rooms).
                  FittedBox(
                    fit: BoxFit.scaleDown,
                    alignment: Alignment.centerLeft,
                    child: Text(
                      value,
                      style: theme.textTheme.headlineSmall?.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ),
                  const SizedBox(height: 2),
                  // The label gives way when the room is tight: it is
                  // shortened with an ellipsis instead of overflowing the
                  // card.
                  Flexible(
                    child: Text(
                      title,
                      style: theme.textTheme.bodySmall,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _ActionCard extends StatelessWidget {
  final String title;
  final IconData icon;
  final VoidCallback onTap;

  const _ActionCard({
    required this.title,
    required this.icon,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(AppBorderRadius.lg),
      child: Container(
        width: 150,
        padding: const EdgeInsets.all(AppSpacing.md),
        decoration: BoxDecoration(
          color: theme.colorScheme.surfaceContainerHighest,
          borderRadius: BorderRadius.circular(AppBorderRadius.lg),
        ),
        child: Column(
          children: [
            Icon(icon, size: 32, color: theme.colorScheme.primary),
            const SizedBox(height: AppSpacing.sm),
            Text(
              title,
              style: theme.textTheme.labelLarge,
              textAlign: TextAlign.center,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
            ),
          ],
        ),
      ),
    );
  }
}

/// One student request in the dashboard list.
///
/// New requests carry the student's name, gender and the room title in the
/// request snapshot itself. A legacy request without them is resolved through
/// the server callable, which also backfills the snapshot — the owner never
/// reads a private student profile directly.
class _OwnerRequestTile extends ConsumerWidget {
  final JoinRequestModel request;

  const _OwnerRequestTile({required this.request});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final theme = Theme.of(context);
    final needsDetails =
        request.studentGender.trim().isEmpty ||
        request.studentName.trim().isEmpty ||
        request.roomTitle.trim().isEmpty;
    final details = needsDetails
        ? ref
              .watch(bookingInteractionDetailsProvider(request.requestId))
              .valueOrNull
        : null;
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
    final tone = statusColors(context, joinRequestTone(request.status));

    return Padding(
      padding: const EdgeInsets.all(AppSpacing.md),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          AppAvatar(name: studentName, radius: 20),
          const SizedBox(width: AppSpacing.sm),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        studentName,
                        style: theme.textTheme.titleSmall?.copyWith(
                          fontWeight: FontWeight.w700,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: AppSpacing.sm),
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: AppSpacing.sm,
                        vertical: 2,
                      ),
                      decoration: BoxDecoration(
                        color: tone.container,
                        borderRadius: BorderRadius.circular(
                          AppBorderRadius.full,
                        ),
                      ),
                      child: Text(
                        request.status.label,
                        style: theme.textTheme.labelSmall?.copyWith(
                          color: tone.onAccent,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 2),
                Text(
                  'Room: $roomTitle',
                  style: theme.textTheme.bodyMedium,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
                Text('Gender: $genderLabel', style: theme.textTheme.bodySmall),
                Text(
                  'Rent: ${AppFormatters.formatCurrency(request.monthlyRentAtJoin)}/month',
                  style: theme.textTheme.bodySmall,
                ),
                const SizedBox(height: 2),
                Text(
                  AppFormatters.formatRelativeTime(request.createdAt),
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
