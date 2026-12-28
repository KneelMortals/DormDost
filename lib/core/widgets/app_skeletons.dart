import 'package:material_ui/material_ui.dart';

import '../motion/index.dart';
import '../theme/app_theme.dart';

/// A quiet grey block with a rounded shape.
///
/// The skeleton is meant to be shown inside [SkeletonCrossfade] (or
/// [SkeletonHandoff]): the shimmer is painted over it, so the blocks keep
/// only the shape of what is coming.
class SkeletonBox extends StatelessWidget {
  final double? width;
  final double? height;
  final BorderRadius? borderRadius;

  const SkeletonBox({this.width, this.height, this.borderRadius, super.key});

  @override
  Widget build(BuildContext context) {
    return Container(
      width: width,
      height: height,
      decoration: BoxDecoration(
        color: Theme.of(context).colorScheme.surfaceContainerHighest,
        borderRadius: borderRadius ?? BorderRadius.circular(AppBorderRadius.sm),
      ),
    );
  }
}

/// Hands a loading placeholder over to the real content.
///
/// While [loading] is true the shimmering [skeleton] is shown. When the data
/// arrives the skeleton fades out while the content fades in — the two
/// overlap during the short hand-over, so the screen never flashes or jumps.
/// With "Remove animations" enabled the two simply swap.
class SkeletonCrossfade extends StatelessWidget {
  final bool loading;
  final Widget skeleton;
  final Widget child;
  final AlignmentGeometry alignment;

  const SkeletonCrossfade({
    required this.loading,
    required this.skeleton,
    required this.child,
    this.alignment = Alignment.topCenter,
    super.key,
  });

  @override
  Widget build(BuildContext context) {
    final allowed = motionAllowed(context);
    return AnimatedSwitcher(
      duration: allowed ? calmMotion : Duration.zero,
      switchInCurve: softEase,
      switchOutCurve: Curves.easeOut,
      layoutBuilder: (currentChild, previousChildren) => Stack(
        alignment: alignment,
        children: [...previousChildren, if (currentChild != null) currentChild],
      ),
      child: loading
          ? KeyedSubtree(
              key: const ValueKey('skeleton'),
              child: SkeletonHandoff(
                loading: true,
                skeleton: skeleton,
                child: const SizedBox.shrink(),
              ),
            )
          : KeyedSubtree(key: const ValueKey('content'), child: child),
    );
  }
}

/// The shape of a room card that is still loading.
class RoomCardSkeleton extends StatelessWidget {
  const RoomCardSkeleton({super.key});

  @override
  Widget build(BuildContext context) {
    final chipRadius = BorderRadius.circular(AppBorderRadius.sm);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const SkeletonBox(
          width: double.infinity,
          height: 160,
          borderRadius: BorderRadius.only(
            topLeft: Radius.circular(AppBorderRadius.lg),
            topRight: Radius.circular(AppBorderRadius.lg),
            bottomLeft: Radius.circular(AppBorderRadius.xs),
            bottomRight: Radius.circular(AppBorderRadius.xs),
          ),
        ),
        const SizedBox(height: AppSpacing.md),
        const SkeletonBox(width: 190, height: 18),
        const SizedBox(height: AppSpacing.sm),
        const SkeletonBox(width: 140, height: 14),
        const SizedBox(height: AppSpacing.md),
        Row(
          children: [
            SkeletonBox(width: 64, height: 22, borderRadius: chipRadius),
            const SizedBox(width: AppSpacing.sm),
            SkeletonBox(width: 82, height: 22, borderRadius: chipRadius),
            const SizedBox(width: AppSpacing.sm),
            SkeletonBox(width: 72, height: 22, borderRadius: chipRadius),
          ],
        ),
      ],
    );
  }
}

/// A list of room-card placeholders.
class RoomListSkeleton extends StatelessWidget {
  final int count;

  const RoomListSkeleton({this.count = 3, super.key});

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (var i = 0; i < count; i++)
          Padding(
            padding: EdgeInsets.only(
              bottom: i == count - 1 ? 0 : AppSpacing.lg,
            ),
            child: const RoomCardSkeleton(),
          ),
      ],
    );
  }
}

/// The shape of a list tile (notification, conversation) that is loading.
class TileSkeleton extends StatelessWidget {
  const TileSkeleton({super.key});

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        const SkeletonBox(
          width: 48,
          height: 48,
          borderRadius: BorderRadius.all(Radius.circular(24)),
        ),
        const SizedBox(width: AppSpacing.md),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: const [
              SkeletonBox(width: 150, height: 16),
              SizedBox(height: AppSpacing.sm),
              SkeletonBox(width: 220, height: 12),
            ],
          ),
        ),
      ],
    );
  }
}

/// A list of tile placeholders.
class TileListSkeleton extends StatelessWidget {
  final int count;

  const TileListSkeleton({this.count = 5, super.key});

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        for (var i = 0; i < count; i++)
          Padding(
            padding: EdgeInsets.only(
              bottom: i == count - 1 ? 0 : AppSpacing.lg,
            ),
            child: const TileSkeleton(),
          ),
      ],
    );
  }
}

/// The shape of a request card that is loading.
class RequestCardSkeleton extends StatelessWidget {
  const RequestCardSkeleton({super.key});

  @override
  Widget build(BuildContext context) {
    final pill = BorderRadius.circular(AppBorderRadius.sm);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            const SkeletonBox(width: 170, height: 18),
            const Spacer(),
            SkeletonBox(width: 78, height: 24, borderRadius: pill),
          ],
        ),
        const SizedBox(height: AppSpacing.md),
        const SkeletonBox(width: double.infinity, height: 14),
        const SizedBox(height: AppSpacing.sm),
        const SkeletonBox(width: 220, height: 14),
        const SizedBox(height: AppSpacing.md),
        Row(
          children: [
            SkeletonBox(width: 104, height: 38, borderRadius: pill),
            const SizedBox(width: AppSpacing.sm),
            SkeletonBox(width: 104, height: 38, borderRadius: pill),
          ],
        ),
      ],
    );
  }
}

/// A list of request-card placeholders.
class RequestListSkeleton extends StatelessWidget {
  final int count;

  const RequestListSkeleton({this.count = 3, super.key});

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (var i = 0; i < count; i++)
          Padding(
            padding: EdgeInsets.only(
              bottom: i == count - 1 ? 0 : AppSpacing.lg,
            ),
            child: const RequestCardSkeleton(),
          ),
      ],
    );
  }
}

/// The shape of the student profile that is loading.
class ProfileSkeleton extends StatelessWidget {
  const ProfileSkeleton({super.key});

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        const SizedBox(height: AppSpacing.lg),
        const SkeletonBox(
          width: 100,
          height: 100,
          borderRadius: BorderRadius.all(Radius.circular(50)),
        ),
        const SizedBox(height: AppSpacing.md),
        const SkeletonBox(width: 160, height: 22),
        const SizedBox(height: AppSpacing.sm),
        const SkeletonBox(width: 210, height: 14),
        const SizedBox(height: AppSpacing.lg),
        const SkeletonBox(width: 96, height: 24),
        const SizedBox(height: AppSpacing.xl),
        for (var i = 0; i < 4; i++)
          Padding(
            padding: const EdgeInsets.only(bottom: AppSpacing.lg),
            child: Row(
              children: [
                const SkeletonBox(
                  width: 24,
                  height: 24,
                  borderRadius: BorderRadius.all(Radius.circular(6)),
                ),
                const SizedBox(width: AppSpacing.md),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: const [
                      SkeletonBox(width: 72, height: 12),
                      SizedBox(height: AppSpacing.sm),
                      SkeletonBox(width: 160, height: 16),
                    ],
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}

/// The shape of the room detail page while the room is loading.
class RoomDetailSkeleton extends StatelessWidget {
  const RoomDetailSkeleton({super.key});

  @override
  Widget build(BuildContext context) {
    final chip = BorderRadius.circular(AppBorderRadius.full);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const SkeletonBox(
          width: double.infinity,
          height: 300,
          borderRadius: BorderRadius.zero,
        ),
        Padding(
          padding: const EdgeInsets.all(AppSpacing.md),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const SkeletonBox(width: 230, height: 26),
              const SizedBox(height: AppSpacing.md),
              const SkeletonBox(width: 170, height: 16),
              const SizedBox(height: AppSpacing.lg),
              const SkeletonBox(width: 140, height: 30),
              const SizedBox(height: AppSpacing.lg),
              const SkeletonBox(width: 120, height: 18),
              const SizedBox(height: AppSpacing.md),
              const SkeletonBox(width: double.infinity, height: 14),
              const SizedBox(height: AppSpacing.sm),
              const SkeletonBox(width: double.infinity, height: 14),
              const SizedBox(height: AppSpacing.sm),
              const SkeletonBox(width: 240, height: 14),
              const SizedBox(height: AppSpacing.lg),
              Wrap(
                spacing: AppSpacing.sm,
                runSpacing: AppSpacing.sm,
                children: [
                  for (var i = 0; i < 4; i++)
                    SkeletonBox(width: 96, height: 32, borderRadius: chip),
                ],
              ),
              const SizedBox(height: AppSpacing.xl),
              const SkeletonBox(
                width: double.infinity,
                height: 52,
                borderRadius: BorderRadius.all(
                  Radius.circular(AppBorderRadius.md),
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }
}
