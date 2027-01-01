import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../../core/index.dart';
import '../../../../features/auth/presentation/providers/auth_provider.dart';

class StudentProfileScreen extends ConsumerWidget {
  const StudentProfileScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    // The live session profile is used here instead of the one-shot
    // `userProfileProvider`. Firebase phone/Google linking and a later
    // verified-email link update the streamed Firestore document; a cached
    // future would keep showing the old contact details.
    final session = ref.watch(authSessionProvider);

    return Scaffold(
      appBar: AppBar(title: const Text('Profile')),
      body: SkeletonCrossfade(
        loading: session.isLoading && !session.hasValue,
        skeleton: const SingleChildScrollView(
          padding: EdgeInsets.all(16),
          child: ProfileSkeleton(),
        ),
        child: session.when(
          data: (session) {
            if (session?.user == null) {
              return const Center(child: Text('Not logged in'));
            }
            final profile = session!.profile;
            if (profile == null) {
              return const Center(child: Text('Profile not found'));
            }
            return SingleChildScrollView(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Center(
                    child: Column(
                      children: [
                        AppAvatar(
                          name: profile.name.isEmpty ? null : profile.name,
                          imageUrl: profile.profileImage,
                          radius: 50,
                        ),
                        const SizedBox(height: 16),
                        Text(
                          profile.name,
                          style: Theme.of(context).textTheme.headlineSmall
                              ?.copyWith(fontWeight: FontWeight.bold),
                        ),
                        const SizedBox(height: 4),
                        Text(
                          profile.email.isNotEmpty
                              ? profile.email
                              : (profile.phone != null &&
                                    profile.phone!.isNotEmpty)
                              ? 'Signed in with your phone number'
                              : 'Signed in',
                          style: Theme.of(context).textTheme.bodyMedium
                              ?.copyWith(
                                color: Theme.of(
                                  context,
                                ).colorScheme.onSurfaceVariant,
                              ),
                        ),
                        const SizedBox(height: 8),
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 12,
                            vertical: 4,
                          ),
                          decoration: BoxDecoration(
                            color: Theme.of(
                              context,
                            ).colorScheme.primary.withValues(alpha: 0.1),
                            borderRadius: BorderRadius.circular(12),
                          ),
                          child: Text(
                            profile.role.displayName,
                            style: TextStyle(
                              color: Theme.of(context).colorScheme.primary,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 32),
                  Text(
                    'Personal Information',
                    style: Theme.of(context).textTheme.titleLarge?.copyWith(
                      fontWeight: FontWeight.bold,
                    ),
                  ),
                  const SizedBox(height: 16),
                  _InfoTile(
                    icon: Icons.person_outline,
                    label: 'Name',
                    value: profile.name,
                  ),
                  _InfoTile(
                    icon: Icons.wc_outlined,
                    label: 'Gender',
                    value: profile.genderLabel,
                  ),
                  _InfoTile(
                    icon: Icons.email_outlined,
                    label: 'Email',
                    value: profile.email,
                  ),
                  _InfoTile(
                    icon: Icons.phone_outlined,
                    label: 'Phone',
                    value: profile.phone ?? 'Not provided',
                  ),
                  _InfoTile(
                    icon: Icons.location_on_outlined,
                    label: 'Role',
                    value: profile.role.displayName,
                  ),
                  if (profile.pincode != null && profile.pincode!.isNotEmpty)
                    _InfoTile(
                      icon: Icons.pin_drop_outlined,
                      label: 'Your area',
                      value: profile.pincode!,
                    ),
                  const SizedBox(height: 24),
                  Card(
                    margin: EdgeInsets.zero,
                    child: Column(children: const [ThemeModeSwitch()]),
                  ),
                  const SizedBox(height: 16),
                  Card(
                    margin: EdgeInsets.zero,
                    child: Column(
                      children: [
                        _ProfileActionTile(
                          icon: Icons.chat_bubble_outline,
                          title: 'Messages',
                          subtitle:
                              'Your chats with the owners and the support team',
                          // The section lives in the shell of the area, so it
                          // is opened with "go".
                          onTap: () => context.go('/student/messages'),
                        ),
                        const Divider(height: 1),
                        _ProfileActionTile(
                          icon: Icons.lock_outline,
                          title: 'Change Password',
                          subtitle: 'We send you a reset link by email',
                          onTap: () {
                            if (profile.email.isEmpty) {
                              InfoDialog.show(
                                context,
                                title: 'No password to change',
                                message:
                                    'This account signs in with your phone '
                                    'number, so it has no password. Add an '
                                    'email address in "Edit Profile" if you '
                                    'want to use a password as well.',
                              );
                              return;
                            }
                            context.push('/forgot-password');
                          },
                        ),
                        const Divider(height: 1),
                        _ProfileActionTile(
                          icon: Icons.notifications_outlined,
                          title: 'Notifications',
                          subtitle: 'See what happened to your bookings',
                          onTap: () => context.go('/notifications'),
                        ),
                        const Divider(height: 1),
                        _ProfileActionTile(
                          icon: Icons.help_outline,
                          title: 'Help & Support',
                          subtitle: 'Chat or email the DormDost team',
                          onTap: () => context.go('/support'),
                        ),
                        const Divider(height: 1),
                        _ProfileActionTile(
                          icon: Icons.privacy_tip_outlined,
                          title: 'Privacy Policy',
                          subtitle: 'How we handle your data',
                          onTap: () => InfoDialog.show(
                            context,
                            title: 'Privacy Policy',
                            message: AppConstants.privacyPolicyText,
                            linkLabel: 'Read full policy',
                            linkUrl: AppConstants.privacyPolicyUrl,
                          ),
                        ),
                        const Divider(height: 1),
                        _ProfileActionTile(
                          icon: Icons.description_outlined,
                          title: 'Terms of Service',
                          subtitle: 'The rules of using DormDost',
                          onTap: () => InfoDialog.show(
                            context,
                            title: 'Terms of Service',
                            message: AppConstants.termsOfServiceText,
                            linkLabel: 'Read full terms',
                            linkUrl: AppConstants.termsOfServiceUrl,
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 16),
                  AppButton(
                    label: 'Edit Profile',
                    onPressed: () {
                      // The route `/student/profile/edit` did not exist —
                      // the router showed its "Page Not Found" page. It is
                      // registered now.
                      context.push('/student/profile/edit');
                    },
                    type: ButtonType.secondary,
                  ),
                  const SizedBox(height: 12),
                  AppButton(
                    label: 'Logout',
                    onPressed: () => signOutAndGoToLogin(context, ref),
                    type: ButtonType.danger,
                  ),
                  const SizedBox(height: 8),
                  Center(
                    child: TextButton.icon(
                      onPressed: () => confirmAndDeleteAccount(context, ref),
                      icon: Icon(
                        Icons.delete_forever_outlined,
                        color: Theme.of(context).colorScheme.error,
                      ),
                      label: Text(
                        'Delete Account',
                        style: TextStyle(
                          color: Theme.of(context).colorScheme.error,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            );
          },
          loading: () => const SizedBox.shrink(),
          error: (error, stack) => Center(child: Text('Error: $error')),
        ),
      ),
    );
  }
}

/// A tappable entry of the profile.
class _ProfileActionTile extends StatelessWidget {
  final IconData icon;
  final String title;
  final String subtitle;
  final VoidCallback onTap;

  const _ProfileActionTile({
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return ListTile(
      leading: Icon(icon),
      title: Text(title),
      subtitle: Text(subtitle),
      trailing: const Icon(Icons.chevron_right),
      onTap: onTap,
    );
  }
}

class _InfoTile extends StatelessWidget {
  final IconData icon;
  final String label;
  final String value;

  const _InfoTile({
    required this.icon,
    required this.label,
    required this.value,
  });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Row(
        children: [
          Icon(icon, color: theme.colorScheme.onSurfaceVariant, size: 24),
          const SizedBox(width: 16),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  label,
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
                Text(
                  value,
                  style: theme.textTheme.bodyMedium?.copyWith(
                    fontWeight: FontWeight.w500,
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
