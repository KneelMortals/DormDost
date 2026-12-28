import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../../../core/index.dart';
import '../../../../firebase/messaging/conversation_repository.dart';
import '../../../../models/messaging_model.dart';
import '../../../auth/presentation/providers/auth_provider.dart';
import '../../../messaging/presentation/providers/messaging_providers.dart';

/// The "Help & Support" screen of a student or a room owner.
///
/// Two ways of reaching the team sit side by side: an in-app thread with the
/// admin support team (the reply arrives in the same thread) and the public
/// [AppConstants.supportEmail] mailbox. The chats with owners and students
/// live in the "Messages" section instead.
class HelpSupportScreen extends ConsumerWidget {
  const HelpSupportScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final conversationsAsync = ref.watch(conversationsProvider);
    final currentUid = ref.watch(currentUserProvider)?.uid ?? '';

    // Only the support threads belong to this screen. The chats with the
    // owners and the students live in the "Messages" section.
    final supportThreads = (conversationsAsync.valueOrNull ?? const [])
        .where((conversation) => conversation.isAdminSupport)
        .toList();

    final theme = Theme.of(context);
    final scheme = theme.colorScheme;

    return Scaffold(
      appBar: AppBar(
        title: const Text('Help & Support'),
        // The screen is opened from the profile with `context.go(...)`,
        // which replaces the navigation stack — without this button there
        // was no way out of the screen on an iPhone.
        leading: const PreviousPageButton(),
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(
          AppSpacing.md,
          AppSpacing.sm,
          AppSpacing.md,
          AppSpacing.xl,
        ),
        children: [
          const _SupportHero(),
          const SizedBox(height: AppSpacing.lg),
          _SectionHeading(
            title: 'Reach the team',
            subtitle: 'Choose what works best for you.',
          ),
          const SizedBox(height: AppSpacing.sm + 4),
          _ContactOptionCard(
            icon: Icons.support_agent_rounded,
            tint: scheme.primary,
            badge: 'Admin Support',
            title: 'Write to the DormDost team',
            description:
                'Chat with the admin support team. Your answer arrives in the '
                'same thread, usually within one working day.',
            action: AppButton(
              label: 'Write to the support team',
              icon: const Icon(Icons.edit_outlined, size: 18),
              onPressed: () => _openComposer(context, ref),
            ),
          ),
          const SizedBox(height: AppSpacing.sm + 4),
          _ContactOptionCard(
            icon: Icons.alternate_email_rounded,
            tint: scheme.secondary,
            badge: 'Email Support',
            title: AppConstants.supportEmail,
            description:
                'Prefer email? Send us the details and the team will reply '
                'to your inbox.',
            action: Row(
              children: [
                Expanded(
                  child: AppButton(
                    label: 'Email support',
                    icon: const Icon(Icons.mail_outline_rounded, size: 18),
                    type: ButtonType.secondary,
                    onPressed: () => _openEmailSupport(context),
                  ),
                ),
                const SizedBox(width: AppSpacing.sm),
                IconButton.filledTonal(
                  tooltip: 'Copy email address',
                  onPressed: () => _copySupportEmail(context),
                  icon: const Icon(Icons.copy_rounded, size: 20),
                ),
              ],
            ),
          ),
          const SizedBox(height: AppSpacing.lg),
          Row(
            children: [
              Expanded(
                child: Text(
                  'Your support messages',
                  style: theme.textTheme.titleMedium?.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
              if (supportThreads.isNotEmpty)
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: AppSpacing.sm + 2,
                    vertical: 4,
                  ),
                  decoration: BoxDecoration(
                    color: scheme.primaryContainer,
                    borderRadius: BorderRadius.circular(AppBorderRadius.full),
                  ),
                  child: Text(
                    '${supportThreads.length}',
                    style: theme.textTheme.labelSmall?.copyWith(
                      color: scheme.onPrimaryContainer,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
            ],
          ),
          const SizedBox(height: AppSpacing.sm + 4),
          if (conversationsAsync.isLoading && supportThreads.isEmpty)
            const _SupportThreadsSkeleton()
          else if (supportThreads.isEmpty)
            const _EmptySupportThreads()
          else
            ...supportThreads.map(
              (conversation) => _SupportThreadTile(
                conversation: conversation,
                unread: conversation.getUnreadCountForViewer(currentUid) > 0,
                onTap: () => context.push(
                  Uri(
                    path: '/chat/${conversation.conversationId}',
                    queryParameters: {'peer': adminSupportIdentity},
                  ).toString(),
                ),
              ),
            ),
        ],
      ),
    );
  }

  /// Opens the form in which the message is written.
  Future<void> _openComposer(BuildContext context, WidgetRef ref) async {
    final conversationId = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (sheetContext) => const _SupportComposer(),
    );
    if (conversationId == null || conversationId.isEmpty) return;
    if (!context.mounted) return;
    context.push(
      Uri(
        path: '/chat/$conversationId',
        queryParameters: {'peer': adminSupportIdentity},
      ).toString(),
    );
  }

  /// Opens the device mail app addressed to the public support mailbox.
  ///
  /// If no mail app is available the address is copied instead, so the user
  /// always leaves with a way to reach the team.
  Future<void> _openEmailSupport(BuildContext context) async {
    final uri = Uri(
      scheme: 'mailto',
      path: AppConstants.supportEmail,
      queryParameters: const {'subject': 'DormDost support request'},
    );
    var launched = false;
    try {
      launched = await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (error) {
      AppLogger.warning('Could not open the support email app', error: error);
    }
    if (launched || !context.mounted) return;
    await _copySupportEmail(
      context,
      message:
          'Could not open your email app. '
          '${AppConstants.supportEmail} copied to clipboard.',
    );
  }

  /// Copies the support address so it can be pasted anywhere.
  Future<void> _copySupportEmail(
    BuildContext context, {
    String message = '${AppConstants.supportEmail} copied to clipboard',
  }) async {
    var copied = true;
    try {
      await Clipboard.setData(
        const ClipboardData(text: AppConstants.supportEmail),
      );
    } catch (error) {
      copied = false;
      AppLogger.warning(
        'Could not copy the support email address',
        error: error,
      );
    }
    if (!context.mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(
            copied ? message : 'Email us at ${AppConstants.supportEmail}',
          ),
        ),
      );
  }
}

/// The green welcome panel at the top of the screen.
class _SupportHero extends StatelessWidget {
  const _SupportHero();

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    const radius = BorderRadius.all(Radius.circular(AppBorderRadius.xl));

    return Container(
      decoration: BoxDecoration(
        borderRadius: radius,
        gradient: const LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [AppColors.primaryDark, AppColors.primary],
        ),
        boxShadow: [
          BoxShadow(
            color: AppColors.primaryDark.withValues(alpha: 0.22),
            blurRadius: 24,
            offset: const Offset(0, 10),
          ),
        ],
      ),
      clipBehavior: Clip.antiAlias,
      child: Stack(
        children: [
          Positioned(
            right: -36,
            top: -48,
            child: Container(
              width: 150,
              height: 150,
              decoration: BoxDecoration(
                color: Colors.white.withValues(alpha: 0.10),
                shape: BoxShape.circle,
              ),
            ),
          ),
          Positioned(
            right: 36,
            bottom: -58,
            child: Container(
              width: 110,
              height: 110,
              decoration: BoxDecoration(
                color: Colors.white.withValues(alpha: 0.07),
                shape: BoxShape.circle,
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.all(AppSpacing.lg),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Container(
                      width: 48,
                      height: 48,
                      decoration: BoxDecoration(
                        color: Colors.white.withValues(alpha: 0.16),
                        shape: BoxShape.circle,
                      ),
                      child: const Icon(
                        Icons.support_agent_rounded,
                        color: Colors.white,
                        size: 26,
                      ),
                    ),
                    const SizedBox(width: AppSpacing.sm + 4),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            'DORMDOST SUPPORT',
                            style: theme.textTheme.labelSmall?.copyWith(
                              color: Colors.white.withValues(alpha: 0.82),
                              fontWeight: FontWeight.w700,
                              letterSpacing: 1.2,
                            ),
                          ),
                          const SizedBox(height: AppSpacing.xs),
                          Text(
                            'How can we help?',
                            style: theme.textTheme.headlineSmall?.copyWith(
                              color: Colors.white,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                          const SizedBox(height: AppSpacing.xs + 2),
                          Text(
                            'Questions about a room, booking or payment? '
                            'We are here for you.',
                            style: theme.textTheme.bodySmall?.copyWith(
                              color: Colors.white.withValues(alpha: 0.88),
                              height: 1.4,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: AppSpacing.md),
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: AppSpacing.sm + 2,
                    vertical: 6,
                  ),
                  decoration: BoxDecoration(
                    color: Colors.white.withValues(alpha: 0.14),
                    borderRadius: BorderRadius.circular(AppBorderRadius.full),
                  ),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Icon(
                        Icons.schedule_rounded,
                        size: 15,
                        color: Colors.white,
                      ),
                      const SizedBox(width: 6),
                      Flexible(
                        child: Text(
                          'Usually replies within 1 working day',
                          style: theme.textTheme.labelSmall?.copyWith(
                            color: Colors.white,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                    ],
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

/// A small heading between two groups of the screen.
class _SectionHeading extends StatelessWidget {
  final String title;
  final String? subtitle;

  const _SectionHeading({required this.title, this.subtitle});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          title,
          style: theme.textTheme.titleMedium?.copyWith(
            fontWeight: FontWeight.w700,
          ),
        ),
        if (subtitle != null) ...[
          const SizedBox(height: 2),
          Text(
            subtitle!,
            style: theme.textTheme.bodySmall?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ),
        ],
      ],
    );
  }
}

/// One way of reaching the support team, with its own action.
class _ContactOptionCard extends StatelessWidget {
  final IconData icon;
  final Color tint;
  final String badge;
  final String title;
  final String description;
  final Widget action;

  const _ContactOptionCard({
    required this.icon,
    required this.tint,
    required this.badge,
    required this.title,
    required this.description,
    required this.action,
  });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;

    return Container(
      padding: const EdgeInsets.all(AppSpacing.md),
      decoration: BoxDecoration(
        color: scheme.surface,
        borderRadius: BorderRadius.circular(AppBorderRadius.lg),
        border: Border.all(
          color: scheme.outlineVariant.withValues(alpha: 0.65),
        ),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(
              alpha: theme.brightness == Brightness.dark ? 0.18 : 0.04,
            ),
            blurRadius: 16,
            offset: const Offset(0, 6),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Container(
                width: 44,
                height: 44,
                decoration: BoxDecoration(
                  color: tint.withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(AppBorderRadius.md),
                ),
                child: Icon(icon, color: tint, size: 23),
              ),
              const SizedBox(width: AppSpacing.sm + 4),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      badge.toUpperCase(),
                      style: theme.textTheme.labelSmall?.copyWith(
                        color: tint,
                        fontWeight: FontWeight.w700,
                        letterSpacing: 0.9,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      title,
                      style: theme.textTheme.titleMedium?.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    const SizedBox(height: AppSpacing.xs),
                    Text(
                      description,
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: scheme.onSurfaceVariant,
                        height: 1.4,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: AppSpacing.md),
          action,
        ],
      ),
    );
  }
}

/// Loading placeholder for the support threads.
class _SupportThreadsSkeleton extends StatelessWidget {
  const _SupportThreadsSkeleton();

  @override
  Widget build(BuildContext context) {
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(AppSpacing.md),
        child: SkeletonHandoff(
          loading: true,
          placeholderHeight: 14,
          placeholderLines: 3,
          child: SizedBox(height: 66, width: double.infinity),
        ),
      ),
    );
  }
}

/// Shown when the account has not written to the support team yet.
class _EmptySupportThreads extends StatelessWidget {
  const _EmptySupportThreads();

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    return Container(
      padding: const EdgeInsets.all(AppSpacing.md),
      decoration: BoxDecoration(
        color: scheme.surface,
        borderRadius: BorderRadius.circular(AppBorderRadius.lg),
        border: Border.all(
          color: scheme.outlineVariant.withValues(alpha: 0.65),
        ),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            width: 42,
            height: 42,
            decoration: BoxDecoration(
              color: scheme.surfaceContainerHighest,
              shape: BoxShape.circle,
            ),
            child: Icon(
              Icons.forum_outlined,
              color: scheme.onSurfaceVariant,
              size: 21,
            ),
          ),
          const SizedBox(width: AppSpacing.sm + 4),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'No support messages yet',
                  style: theme.textTheme.titleSmall?.copyWith(
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 3),
                Text(
                  'Start a chat with Admin Support above. Replies will appear '
                  'here and in Messages.',
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: scheme.onSurfaceVariant,
                    height: 1.4,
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

/// One support thread of the account.
class _SupportThreadTile extends StatelessWidget {
  final ConversationModel conversation;
  final bool unread;
  final VoidCallback onTap;

  const _SupportThreadTile({
    required this.conversation,
    required this.unread,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final title = conversation.subject.isNotEmpty
        ? conversation.subject
        : 'DormDost Support';

    return Card(
      margin: const EdgeInsets.only(bottom: AppSpacing.sm + 2),
      clipBehavior: Clip.antiAlias,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(AppBorderRadius.lg),
        side: BorderSide(
          color: unread
              ? scheme.primary.withValues(alpha: 0.35)
              : scheme.outlineVariant.withValues(alpha: 0.65),
        ),
      ),
      child: InkWell(
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.all(AppSpacing.md),
          child: Row(
            children: [
              Stack(
                children: [
                  Container(
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      boxShadow: [
                        BoxShadow(
                          color: scheme.primary.withValues(alpha: 0.16),
                          blurRadius: 8,
                          offset: const Offset(0, 3),
                        ),
                      ],
                    ),
                    child: const AppAvatar(name: 'DormDost Admin', radius: 24),
                  ),
                  if (unread)
                    Positioned(
                      right: 0,
                      top: 0,
                      child: Container(
                        width: 12,
                        height: 12,
                        decoration: BoxDecoration(
                          color: scheme.primary,
                          shape: BoxShape.circle,
                          border: Border.all(color: scheme.surface, width: 2),
                        ),
                      ),
                    ),
                ],
              ),
              const SizedBox(width: AppSpacing.md),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      title,
                      style: theme.textTheme.titleMedium?.copyWith(
                        fontWeight: unread ? FontWeight.w700 : FontWeight.w600,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    const SizedBox(height: 2),
                    Text(
                      conversation.lastMessage.isEmpty
                          ? 'No messages yet'
                          : conversation.lastMessage,
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: scheme.onSurfaceVariant,
                        fontWeight: unread ? FontWeight.w600 : FontWeight.w400,
                      ),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              const SizedBox(width: AppSpacing.sm),
              Column(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: [
                  Text(
                    AppFormatters.formatRelativeTime(
                      conversation.lastMessageAt,
                    ),
                    style: theme.textTheme.labelSmall?.copyWith(
                      color: scheme.onSurfaceVariant,
                    ),
                  ),
                  const SizedBox(height: 6),
                  Icon(
                    Icons.chevron_right_rounded,
                    size: 20,
                    color: scheme.onSurfaceVariant,
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// The form in which the question is written.
///
/// The sheet returns the id of the thread, so the screen can open the chat
/// right after the message was stored.
class _SupportComposer extends ConsumerStatefulWidget {
  const _SupportComposer();

  @override
  ConsumerState<_SupportComposer> createState() => _SupportComposerState();
}

class _SupportComposerState extends ConsumerState<_SupportComposer> {
  final _subjectController = TextEditingController();
  final _messageController = TextEditingController();
  bool _sending = false;
  String? _error;

  @override
  void dispose() {
    _subjectController.dispose();
    _messageController.dispose();
    super.dispose();
  }

  Future<void> _send() async {
    final message = _messageController.text.trim();
    if (message.isEmpty) {
      setState(() => _error = 'Enter a message');
      return;
    }
    if (_sending) return;

    setState(() {
      _sending = true;
      _error = null;
    });

    try {
      final repository = ref.read(conversationRepositoryProvider);
      final result = await repository.startSupportConversation(
        content: message,
        subject: _subjectController.text.trim(),
      );
      if (!mounted) return;
      Navigator.of(context).pop(result.conversationId);
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _sending = false;
        _error = error.toString().replaceFirst('Exception: ', '');
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;

    return Padding(
      // The keyboard covers the lower half of the screen. The sheet moves
      // up with it, so the field and the button stay visible.
      padding: EdgeInsets.only(
        bottom: MediaQuery.of(context).viewInsets.bottom,
      ),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 40,
              height: 4,
              margin: const EdgeInsets.only(top: 10, bottom: 4),
              decoration: BoxDecoration(
                color: scheme.outlineVariant,
                borderRadius: BorderRadius.circular(AppBorderRadius.full),
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(
                AppSpacing.md,
                AppSpacing.sm,
                AppSpacing.md,
                AppSpacing.md,
              ),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Container(
                        width: 42,
                        height: 42,
                        decoration: BoxDecoration(
                          color: scheme.primaryContainer.withValues(alpha: 0.7),
                          shape: BoxShape.circle,
                        ),
                        child: Icon(
                          Icons.chat_bubble_outline_rounded,
                          color: scheme.primary,
                          size: 20,
                        ),
                      ),
                      const SizedBox(width: AppSpacing.sm + 4),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              'Send a message',
                              style: theme.textTheme.titleLarge?.copyWith(
                                fontWeight: FontWeight.w700,
                              ),
                            ),
                            const SizedBox(height: 2),
                            Text(
                              'Tell us what happened. Admin Support answers '
                              'in this thread.',
                              style: theme.textTheme.bodySmall?.copyWith(
                                color: scheme.onSurfaceVariant,
                                height: 1.4,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: AppSpacing.lg),
                  AppTextField(
                    label: 'Subject (optional)',
                    hint: 'What is it about?',
                    controller: _subjectController,
                    maxLength: 120,
                    textInputAction: TextInputAction.next,
                    prefixIcon: const Icon(Icons.subject_rounded, size: 20),
                  ),
                  const SizedBox(height: AppSpacing.sm),
                  AppTextField(
                    label: 'Your message',
                    hint: 'Describe your problem',
                    controller: _messageController,
                    maxLines: 5,
                    maxLength: 1000,
                    keyboardType: TextInputType.multiline,
                    textInputAction: TextInputAction.newline,
                    textCapitalization: TextCapitalization.sentences,
                  ),
                  if (_error != null) ...[
                    const SizedBox(height: AppSpacing.sm),
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.all(AppSpacing.sm + 2),
                      decoration: BoxDecoration(
                        color: scheme.errorContainer.withValues(alpha: 0.65),
                        borderRadius: BorderRadius.circular(AppBorderRadius.md),
                      ),
                      child: Row(
                        children: [
                          Icon(
                            Icons.error_outline_rounded,
                            size: 18,
                            color: scheme.error,
                          ),
                          const SizedBox(width: AppSpacing.sm),
                          Expanded(
                            child: Text(
                              _error!,
                              style: theme.textTheme.bodySmall?.copyWith(
                                color: scheme.error,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                  const SizedBox(height: AppSpacing.md),
                  AppButton(
                    label: 'Send message',
                    icon: const Icon(Icons.send_rounded, size: 18),
                    isLoading: _sending,
                    onPressed: _sending ? null : _send,
                  ),
                  const SizedBox(height: AppSpacing.xs),
                  AppButton(
                    label: 'Cancel',
                    type: ButtonType.text,
                    onPressed: _sending
                        ? null
                        : () => Navigator.of(context).pop(),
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
