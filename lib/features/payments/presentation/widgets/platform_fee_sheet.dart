import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:qr_flutter/qr_flutter.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../../../core/index.dart';
import '../../../../firebase/payments/payment_repository.dart';
import '../../../../models/join_request_model.dart';
import '../../../../services/payment_service.dart';
import '../../../../services/razorpay_checkout_models.dart';

/// How the platform-fee sheet ended.
enum PlatformFeeOutcome {
  /// The booking is confirmed — the payment was captured (or the fee was
  /// waived and the server activated the booking directly).
  confirmed,

  /// A captured payment could not activate the booking and was refunded, or
  /// is being refunded automatically.
  refunded,

  /// The sheet was closed without a confirmed booking.
  dismissed,
}

/// Which way the payer chose to pay the platform fee.
enum _PayMethod {
  /// Scan a Razorpay Payment Link rendered as a QR code (or open its page).
  qr,

  /// Open Razorpay Checkout inside the app / browser.
  checkout,
}

/// Shows the platform-fee sheet for [request].
///
/// The server decides the fee from the agreed terms and settles the booking
/// automatically as soon as Razorpay reports the payment — either through the
/// QR code (a Razorpay Payment Link) or through Razorpay Checkout. There is no
/// admin verification step.
Future<PlatformFeeOutcome> showPlatformFeeSheet(
  BuildContext context,
  JoinRequestModel request, {
  String title = 'Pay Platform Fee',
}) async {
  final outcome = await showModalBottomSheet<PlatformFeeOutcome>(
    context: context,
    isScrollControlled: true,
    backgroundColor: Colors.transparent,
    builder: (sheetContext) => PlatformFeeSheet(request: request, title: title),
  );
  return outcome ?? PlatformFeeOutcome.dismissed;
}

/// The platform-fee sheet with two ways to pay.
///
/// The amount, the currency and the payment sessions are always decided by
/// the server. The sheet handles the states the server can answer with:
///
///  * the **fee is waived** (0 %) — the booking is confirmed immediately,
///  * the fee has **already been paid** for this booking,
///  * the **other party** pays the fee — the payer is shown an explanation,
///  * **this caller pays** — the sheet offers two options:
///      * **Scan QR** (default): the server creates a Razorpay Payment Link
///        for the agreed fee; the sheet renders its `short_url` as a QR code,
///        offers to open or copy the link, and polls the server until the
///        payment settles the booking automatically,
///      * **Checkout**: Razorpay Checkout opens with a server-created order
///        and the signed result is verified by the server.
class PlatformFeeSheet extends ConsumerStatefulWidget {
  final JoinRequestModel request;
  final String title;

  const PlatformFeeSheet({
    required this.request,
    this.title = 'Pay Platform Fee',
    super.key,
  });

  @override
  ConsumerState<PlatformFeeSheet> createState() => _PlatformFeeSheetState();
}

class _PlatformFeeSheetState extends ConsumerState<PlatformFeeSheet>
    with WidgetsBindingObserver {
  static const _pollInterval = Duration(seconds: 3);

  RazorpayOrderSession? _session;
  bool _loadingSession = true;
  String? _sessionError;

  _PayMethod _method = _PayMethod.qr;

  bool _busy = false;
  String? _error;
  String? _notice;

  /// Kept when the checkout succeeded but the server verification failed, so
  /// the payer can retry the confirmation without paying a second time.
  RazorpayCheckoutResult? _unverifiedResult;

  // Razorpay Payment Link (QR code) state.
  RazorpayPaymentLinkSession? _linkSession;
  bool _loadingLink = false;
  String? _linkError;
  String? _linkNotice;
  RazorpayPaymentLinkStatus? _linkStatus;
  bool _pollInFlight = false;
  Timer? _pollTimer;

  RazorpayVerificationResult? _verification;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _loadSession();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _stopPolling();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // The payer often leaves the app to scan the QR with another phone or to
    // pay on the opened payment page. Check immediately when they come back.
    if (state != AppLifecycleState.resumed || _method != _PayMethod.qr) return;
    final link = _linkSession;
    if (link == null || !link.hasLink || _verification != null) return;
    if (_loadingLink || _isLinkClosed(_linkStatus)) return;
    _startPolling();
    _pollLink();
  }

  Future<void> _loadSession() async {
    _stopPolling();
    setState(() {
      _loadingSession = true;
      _sessionError = null;
      _session = null;
      _error = null;
      _notice = null;
      _unverifiedResult = null;
      _verification = null;
      _linkSession = null;
      _loadingLink = false;
      _linkError = null;
      _linkNotice = null;
      _linkStatus = null;
    });
    try {
      final session = await ref
          .read(paymentRepositoryProvider)
          .createRazorpayOrder(requestId: widget.request.requestId);
      if (!mounted) return;
      setState(() {
        _session = session;
        _loadingSession = false;
      });
      // The QR code is the default way to pay: create (or reuse) the payment
      // link as soon as the server has confirmed that this caller pays.
      // Razorpay Checkout is only opened when the payer chooses it.
      if (session.requiresCheckout && _method == _PayMethod.qr) {
        await _loadPaymentLink();
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loadingSession = false;
        _sessionError = readableAuthError(e);
      });
    }
  }

  Future<void> _loadPaymentLink() async {
    if (_loadingLink) return;
    _stopPolling();
    setState(() {
      _loadingLink = true;
      _linkError = null;
      _linkNotice = null;
      _linkStatus = null;
      _linkSession = null;
    });
    try {
      final link = await ref
          .read(paymentRepositoryProvider)
          .createRazorpayPaymentLink(requestId: widget.request.requestId);
      if (!mounted) return;
      setState(() {
        _linkSession = link;
        _loadingLink = false;
      });
      if (link.hasLink) {
        _startPolling();
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loadingLink = false;
        _linkError = readableAuthError(e);
      });
    }
  }

  void _stopPolling() {
    _pollTimer?.cancel();
    _pollTimer = null;
  }

  bool _isLinkClosed(RazorpayPaymentLinkStatus? status) =>
      status != null && (status.isExpired || status.isCancelled);

  void _startPolling() {
    _stopPolling();
    if (!mounted || _method != _PayMethod.qr) return;
    final link = _linkSession;
    if (link == null || !link.hasLink || _verification != null) return;
    if (_isLinkClosed(_linkStatus)) return;
    _pollTimer = Timer.periodic(_pollInterval, (_) => _pollLink());
  }

  Future<void> _pollLink() async {
    if (!mounted || _pollInFlight || _method != _PayMethod.qr) return;
    final link = _linkSession;
    if (link == null || !link.hasLink) return;
    _pollInFlight = true;
    try {
      final status = await ref
          .read(paymentRepositoryProvider)
          .checkRazorpayPaymentLink(
            requestId: widget.request.requestId,
            linkId: link.paymentLinkId,
          );
      if (!mounted) return;
      if (status.isSettled) {
        _stopPolling();
        setState(() {
          _linkStatus = status;
          _verification = status.toVerification();
        });
        return;
      }
      if (status.isExpired || status.isCancelled) {
        _stopPolling();
        setState(() => _linkStatus = status);
        return;
      }
      // Still waiting. The first pending answer is remembered so a server
      // reported expiry can be shown without rebuilding on every poll.
      if (_linkStatus == null && status.expiresAt.isNotEmpty) {
        setState(() => _linkStatus = status);
      }
    } catch (_) {
      // Transient errors while polling are ignored: the timer keeps trying,
      // and a webhook or the scheduled reconciliation settles a payment even
      // if the app is closed.
    } finally {
      _pollInFlight = false;
    }
  }

  void _selectMethod(_PayMethod method) {
    if (_method == method) return;
    setState(() {
      _method = method;
      _error = null;
      _notice = null;
      _linkNotice = null;
    });
    if (method == _PayMethod.qr) {
      final link = _linkSession;
      if (link == null) {
        _loadPaymentLink();
      } else if (_verification == null &&
          link.hasLink &&
          !_isLinkClosed(_linkStatus)) {
        _startPolling();
        _pollLink();
      }
    } else {
      _stopPolling();
    }
  }

  Future<void> _startCheckout() async {
    final session = _session;
    if (session == null || _busy) return;
    _stopPolling();

    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
      _unverifiedResult = null;
    });

    RazorpayCheckoutResult result;
    try {
      result = await ref.read(paymentServiceProvider).openCheckout(session);
    } on RazorpayCheckoutException catch (e) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        if (e.isCancelled) {
          _notice =
              'Payment cancelled. You can try again whenever you are ready.';
        } else {
          _error = e.message;
        }
      });
      return;
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = 'Razorpay Checkout could not be opened. Please try again.';
      });
      return;
    }

    if (!mounted) return;
    setState(() => _unverifiedResult = result);
    await _verifyResult(result);
  }

  Future<void> _verifyResult(RazorpayCheckoutResult result) async {
    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
    });
    try {
      final verification = await ref
          .read(paymentRepositoryProvider)
          .verifyRazorpayPayment(
            requestId: widget.request.requestId,
            orderId: result.orderId,
            paymentId: result.paymentId,
            signature: result.signature,
          );
      if (!mounted) return;
      setState(() {
        _verification = verification;
        _busy = false;
        _unverifiedResult = null;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error =
            'We could not confirm your payment yet. ${readableAuthError(e)} '
            'If money was deducted, do not pay again — tap Retry confirmation '
            'in a moment. Your booking is also confirmed automatically once '
            'Razorpay reports the payment to DormDost.';
      });
    }
  }

  Future<void> _openPaymentLink() async {
    final link = _linkSession;
    final uri = link == null ? null : Uri.tryParse(link.shortUrl);
    if (uri == null || !uri.hasScheme) return;
    final failureNotice = link!.isDirectUpiQr
        ? 'Could not open a UPI app on this device. Scan the QR code with '
              'any UPI app on your phone to pay.'
        : 'Could not open the payment page. Copy the link and open it in '
              'your browser.';
    try {
      final opened = await launchUrl(uri, mode: LaunchMode.externalApplication);
      if (!mounted || opened) return;
      setState(() {
        _linkNotice = failureNotice;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _linkNotice = failureNotice;
      });
    }
  }

  Future<void> _copyPaymentLink() async {
    final link = _linkSession;
    if (link == null || link.shortUrl.isEmpty) return;
    final directUpi = link.isDirectUpiQr;
    final payeeVpa = link.upiPayeeVpa;
    final copyValue = directUpi && payeeVpa.isNotEmpty
        ? payeeVpa
        : link.shortUrl;
    await Clipboard.setData(ClipboardData(text: copyValue));
    if (!mounted) return;
    setState(() {
      _linkNotice = directUpi
          ? (payeeVpa.isNotEmpty
                ? 'UPI ID copied. You can also scan the QR code with any UPI '
                      'app on your phone.'
                : 'UPI payment details copied.')
          : 'Payment link copied. Open it in your browser to pay.';
    });
  }

  void _close(PlatformFeeOutcome outcome) {
    _stopPolling();
    if (!mounted) return;
    Navigator.pop(context, outcome);
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Container(
      decoration: BoxDecoration(
        color: theme.colorScheme.surface,
        borderRadius: const BorderRadius.vertical(top: Radius.circular(24)),
      ),
      padding: EdgeInsets.only(
        bottom: MediaQuery.of(context).viewInsets.bottom + 24,
        top: 24,
        left: 24,
        right: 24,
      ),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Center(
              child: Container(
                width: 40,
                height: 4,
                decoration: BoxDecoration(
                  color: theme.colorScheme.onSurfaceVariant.withValues(
                    alpha: 0.3,
                  ),
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
            ),
            const SizedBox(height: 24),
            Text(widget.title, style: theme.textTheme.headlineSmall),
            const SizedBox(height: 8),
            _buildBody(theme),
          ],
        ),
      ),
    );
  }

  Widget _buildBody(ThemeData theme) {
    final verification = _verification;
    if (verification != null) {
      return _buildVerification(theme, verification);
    }

    if (_loadingSession) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: AppSpacing.xl),
        child: Column(
          children: [
            const Center(child: CircularProgressIndicator()),
            const SizedBox(height: AppSpacing.md),
            Text(
              'Preparing payment options…',
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ],
        ),
      );
    }

    final session = _session;
    if (session == null) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            _sessionError ?? 'The payment session could not be created.',
            style: theme.textTheme.bodyMedium?.copyWith(
              color: theme.colorScheme.error,
            ),
          ),
          const SizedBox(height: AppSpacing.lg),
          SizedBox(
            width: double.infinity,
            child: FilledButton(
              onPressed: _loadSession,
              child: const Text('Try again'),
            ),
          ),
        ],
      );
    }

    if (session.feeWaived) {
      return _buildConfirmed(theme, session.message);
    }

    if (session.alreadySettled) {
      return _buildAlreadySettled(theme, session.message);
    }

    if (!session.youPay) {
      return _buildOtherPayer(theme, session);
    }

    if (!session.requiresCheckout) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'The payment session is incomplete. Please try again.',
            style: theme.textTheme.bodyMedium?.copyWith(
              color: theme.colorScheme.error,
            ),
          ),
          const SizedBox(height: AppSpacing.lg),
          SizedBox(
            width: double.infinity,
            child: FilledButton(
              onPressed: _loadSession,
              child: const Text('Reload payment'),
            ),
          ),
        ],
      );
    }

    return _buildPayOptions(theme, session);
  }

  Widget _buildPayOptions(ThemeData theme, RazorpayOrderSession session) {
    final amountLabel = AppFormatters.formatCurrencyWithDecimals(
      session.amount,
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          'Amount: $amountLabel',
          style: theme.textTheme.titleLarge?.copyWith(
            color: theme.colorScheme.primary,
            fontWeight: FontWeight.bold,
          ),
        ),
        const SizedBox(height: 4),
        Text(
          session.feePercentage > 0
              ? 'Platform fee (${session.feePercentage.toStringAsFixed(0)}% of '
                    'monthly rent) · paid securely via Razorpay'
              : 'Platform fee · paid securely via Razorpay',
          style: theme.textTheme.bodyMedium?.copyWith(
            color: theme.colorScheme.onSurfaceVariant,
          ),
        ),
        const SizedBox(height: AppSpacing.md),
        Center(
          child: SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: SegmentedButton<_PayMethod>(
              showSelectedIcon: false,
              segments: const [
                ButtonSegment(
                  value: _PayMethod.qr,
                  label: Text('Scan QR'),
                  icon: Icon(Icons.qr_code_2),
                ),
                ButtonSegment(
                  value: _PayMethod.checkout,
                  label: Text('Checkout'),
                  icon: Icon(Icons.lock_outline),
                ),
              ],
              selected: {_method},
              onSelectionChanged: (selection) => _selectMethod(selection.first),
            ),
          ),
        ),
        const SizedBox(height: AppSpacing.lg),
        if (_method == _PayMethod.qr)
          _buildQrTab(theme, session)
        else
          _buildCheckoutTab(theme, session),
      ],
    );
  }

  Widget _buildQrTab(ThemeData theme, RazorpayOrderSession session) {
    if (_loadingLink) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: AppSpacing.xl),
        child: Column(
          children: [
            const Center(child: CircularProgressIndicator()),
            const SizedBox(height: AppSpacing.md),
            Text(
              'Creating payment QR code…',
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ],
        ),
      );
    }

    if (_linkError != null) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            _linkError!,
            style: theme.textTheme.bodyMedium?.copyWith(
              color: theme.colorScheme.error,
            ),
          ),
          const SizedBox(height: AppSpacing.lg),
          SizedBox(
            width: double.infinity,
            child: FilledButton(
              onPressed: _loadPaymentLink,
              child: const Text('Try again'),
            ),
          ),
          const SizedBox(height: AppSpacing.sm),
          SizedBox(
            width: double.infinity,
            child: OutlinedButton(
              onPressed: () => _selectMethod(_PayMethod.checkout),
              child: const Text('Pay with Razorpay Checkout'),
            ),
          ),
        ],
      );
    }

    final link = _linkSession;
    if (link == null) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'The payment QR code is not ready yet.',
            style: theme.textTheme.bodyMedium,
          ),
          const SizedBox(height: AppSpacing.lg),
          SizedBox(
            width: double.infinity,
            child: FilledButton(
              onPressed: _loadPaymentLink,
              child: const Text('Create QR code'),
            ),
          ),
        ],
      );
    }

    if (link.feeWaived) {
      return _buildConfirmed(theme, link.message);
    }
    if (link.alreadySettled) {
      return _buildAlreadySettled(theme, link.message);
    }
    if (!link.youPay) {
      return _buildOtherPayerContent(
        theme,
        payer: link.payer,
        message: link.message,
        amount: link.amount,
        feePercentage: link.feePercentage,
      );
    }
    if (!link.hasLink) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'The payment QR code could not be created. Please try again.',
            style: theme.textTheme.bodyMedium?.copyWith(
              color: theme.colorScheme.error,
            ),
          ),
          const SizedBox(height: AppSpacing.lg),
          SizedBox(
            width: double.infinity,
            child: FilledButton(
              onPressed: _loadPaymentLink,
              child: const Text('Try again'),
            ),
          ),
        ],
      );
    }

    final status = _linkStatus;
    if (_isLinkClosed(status)) {
      final expired = status!.isExpired;
      final fallbackMessage = expired
          ? 'This QR code has expired. Generate a new QR code to pay.'
          : 'This payment QR code was cancelled. Generate a new QR code to '
                'pay.';
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _buildNotice(
            theme,
            expired ? Icons.timer_off_outlined : Icons.cancel_outlined,
            status.message.isNotEmpty ? status.message : fallbackMessage,
          ),
          const SizedBox(height: AppSpacing.lg),
          SizedBox(
            width: double.infinity,
            child: FilledButton.icon(
              onPressed: _loadPaymentLink,
              icon: const Icon(Icons.qr_code_2),
              label: const Text('Generate new QR code'),
            ),
          ),
          const SizedBox(height: AppSpacing.sm),
          SizedBox(
            width: double.infinity,
            child: OutlinedButton(
              onPressed: () => _selectMethod(_PayMethod.checkout),
              child: const Text('Pay with Razorpay Checkout'),
            ),
          ),
        ],
      );
    }

    final amount = session.amount > 0 ? session.amount : link.amount;
    final amountLabel = AppFormatters.formatCurrencyWithDecimals(amount);
    final directUpi = link.isDirectUpiQr;
    final expiresAt =
        link.expiresAtDate ??
        (status != null && status.expiresAt.isNotEmpty
            ? DateTime.tryParse(status.expiresAt)?.toLocal()
            : null);
    final expiresLabel = expiresAt == null
        ? ''
        : MaterialLocalizations.of(context).formatTimeOfDay(
            TimeOfDay.fromDateTime(expiresAt),
            alwaysUse24HourFormat: MediaQuery.of(context).alwaysUse24HourFormat,
          );

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Center(
          child: Container(
            padding: const EdgeInsets.all(AppSpacing.md),
            decoration: BoxDecoration(
              color: Colors.white,
              borderRadius: BorderRadius.circular(AppBorderRadius.md),
              border: Border.all(color: theme.colorScheme.outlineVariant),
            ),
            child: QrImageView(
              key: const ValueKey('payment-link-qr'),
              data: link.shortUrl,
              version: QrVersions.auto,
              size: 200,
              backgroundColor: Colors.white,
              eyeStyle: const QrEyeStyle(
                eyeShape: QrEyeShape.square,
                color: Colors.black,
              ),
              dataModuleStyle: const QrDataModuleStyle(
                dataModuleShape: QrDataModuleShape.square,
                color: Colors.black,
              ),
            ),
          ),
        ),
        const SizedBox(height: AppSpacing.md),
        Center(
          child: Text(
            directUpi
                ? 'Scan this QR code with any UPI app (GPay, PhonePe, Paytm) '
                      'to pay $amountLabel directly.'
                : 'Scan this QR code with any UPI app or your phone camera '
                      'to pay $amountLabel.',
            textAlign: TextAlign.center,
            style: theme.textTheme.bodyMedium,
          ),
        ),
        if (expiresLabel.isNotEmpty) ...[
          const SizedBox(height: AppSpacing.xs),
          Center(
            child: Text(
              'QR code valid until $expiresLabel',
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ),
        ],
        const SizedBox(height: AppSpacing.md),
        Row(
          children: [
            Expanded(
              child: FilledButton.icon(
                onPressed: _openPaymentLink,
                icon: const Icon(Icons.open_in_new, size: 18),
                label: Text(directUpi ? 'Open UPI app' : 'Open page'),
              ),
            ),
            const SizedBox(width: AppSpacing.sm),
            Expanded(
              child: OutlinedButton.icon(
                onPressed: _copyPaymentLink,
                icon: const Icon(Icons.copy_outlined, size: 18),
                label: Text(directUpi ? 'Copy UPI ID' : 'Copy link'),
              ),
            ),
          ],
        ),
        if (_linkNotice != null) ...[
          const SizedBox(height: AppSpacing.md),
          _buildNotice(theme, Icons.info_outline, _linkNotice!),
        ],
        const SizedBox(height: AppSpacing.md),
        Container(
          width: double.infinity,
          padding: const EdgeInsets.all(AppSpacing.md),
          decoration: BoxDecoration(
            color: theme.colorScheme.primaryContainer,
            borderRadius: BorderRadius.circular(AppBorderRadius.md),
          ),
          child: Row(
            children: [
              const SizedBox(
                width: 16,
                height: 16,
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
              const SizedBox(width: AppSpacing.sm),
              Expanded(
                child: Text(
                  'Waiting for payment… Your booking is confirmed '
                  'automatically as soon as the payment goes through. No admin '
                  'approval is needed.',
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: theme.colorScheme.onPrimaryContainer,
                  ),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: AppSpacing.md),
        SizedBox(
          width: double.infinity,
          child: TextButton(
            onPressed: () => _close(PlatformFeeOutcome.dismissed),
            child: const Text('Cancel'),
          ),
        ),
      ],
    );
  }

  Widget _buildCheckoutTab(ThemeData theme, RazorpayOrderSession session) {
    final amountLabel = AppFormatters.formatCurrencyWithDecimals(
      session.amount,
    );
    final retryingVerification = _unverifiedResult != null;
    final hasFailure = _error != null || _notice != null;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Container(
          padding: const EdgeInsets.all(AppSpacing.md),
          decoration: BoxDecoration(
            color: theme.colorScheme.primaryContainer,
            borderRadius: BorderRadius.circular(AppBorderRadius.md),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text('How it works', style: theme.textTheme.labelLarge),
              const SizedBox(height: AppSpacing.xs),
              Text(
                '1. Complete the payment in Razorpay Checkout (UPI, cards, '
                'net banking, wallets).',
                style: theme.textTheme.bodySmall,
              ),
              Text(
                '2. Your booking is confirmed automatically as soon as the '
                'payment is received. No admin approval is needed.',
                style: theme.textTheme.bodySmall,
              ),
              Text(
                '3. The rent is settled directly between you and the other '
                'party after that.',
                style: theme.textTheme.bodySmall,
              ),
            ],
          ),
        ),
        const SizedBox(height: AppSpacing.lg),

        if (_notice != null) ...[
          _buildNotice(theme, Icons.info_outline, _notice!),
          const SizedBox(height: AppSpacing.md),
        ],

        if (_error != null) ...[
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(AppSpacing.sm),
            decoration: BoxDecoration(
              color: theme.colorScheme.errorContainer,
              borderRadius: BorderRadius.circular(AppBorderRadius.md),
            ),
            child: Text(
              _error!,
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onErrorContainer,
              ),
            ),
          ),
          const SizedBox(height: AppSpacing.md),
        ],

        if (retryingVerification) ...[
          SizedBox(
            width: double.infinity,
            child: FilledButton.icon(
              onPressed: _busy ? null : () => _verifyResult(_unverifiedResult!),
              icon: _busy
                  ? const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.refresh),
              label: Text(_busy ? 'Confirming payment…' : 'Retry confirmation'),
            ),
          ),
          const SizedBox(height: AppSpacing.sm),
          SizedBox(
            width: double.infinity,
            child: OutlinedButton(
              onPressed: _busy
                  ? null
                  : () => _close(PlatformFeeOutcome.dismissed),
              child: const Text('Close'),
            ),
          ),
        ] else ...[
          SizedBox(
            width: double.infinity,
            child: FilledButton.icon(
              onPressed: _busy ? null : _startCheckout,
              icon: _busy
                  ? const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.lock_outline),
              label: Text(
                _busy
                    ? 'Please wait…'
                    : hasFailure
                    ? 'Try payment again'
                    : 'Pay $amountLabel securely',
              ),
            ),
          ),
          const SizedBox(height: AppSpacing.sm),
          SizedBox(
            width: double.infinity,
            child: TextButton(
              onPressed: _busy
                  ? null
                  : () => _close(PlatformFeeOutcome.dismissed),
              child: const Text('Cancel'),
            ),
          ),
        ],

        const SizedBox(height: AppSpacing.sm),
        Text(
          'Payments are processed securely by Razorpay. DormDost never sees '
          'or stores your card or UPI details.',
          textAlign: TextAlign.center,
          style: theme.textTheme.bodySmall?.copyWith(
            color: theme.colorScheme.onSurfaceVariant,
          ),
        ),
      ],
    );
  }

  Widget _buildConfirmed(ThemeData theme, String message) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _buildNotice(
          theme,
          Icons.verified_outlined,
          message.isNotEmpty
              ? message
              : 'No platform fee is due for this booking. Your booking is '
                    'confirmed.',
        ),
        const SizedBox(height: AppSpacing.lg),
        SizedBox(
          width: double.infinity,
          child: FilledButton(
            onPressed: () => _close(PlatformFeeOutcome.confirmed),
            child: const Text('Done'),
          ),
        ),
      ],
    );
  }

  Widget _buildAlreadySettled(ThemeData theme, String message) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _buildNotice(
          theme,
          Icons.check_circle_outline,
          message.isNotEmpty
              ? message
              : 'The platform fee for this booking has already been paid. The '
                    'rent is settled directly with the room owner.',
        ),
        const SizedBox(height: AppSpacing.lg),
        SizedBox(
          width: double.infinity,
          child: FilledButton(
            onPressed: () => _close(PlatformFeeOutcome.dismissed),
            child: const Text('Close'),
          ),
        ),
      ],
    );
  }

  Widget _buildOtherPayer(ThemeData theme, RazorpayOrderSession session) {
    return _buildOtherPayerContent(
      theme,
      payer: session.payer,
      message: session.message,
      amount: session.amount,
      feePercentage: session.feePercentage,
    );
  }

  Widget _buildOtherPayerContent(
    ThemeData theme, {
    required String payer,
    required String message,
    required double amount,
    required double feePercentage,
  }) {
    final payerLabel = payer == 'owner'
        ? 'room owner'
        : payer == 'student'
        ? 'student'
        : 'other party';
    final fallback =
        'The DormDost platform fee for this request is paid by the '
        '$payerLabel. You only pay the rent directly. The booking is '
        'confirmed automatically once the payment is received.';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _buildNotice(
          theme,
          Icons.info_outline,
          message.isNotEmpty ? message : fallback,
        ),
        if (amount > 0) ...[
          const SizedBox(height: AppSpacing.md),
          Text(
            'Platform fee: ${AppFormatters.formatCurrency(amount)}'
            '${feePercentage > 0 ? ' (${feePercentage.toStringAsFixed(0)}%)' : ''}',
            style: theme.textTheme.bodyMedium,
          ),
        ],
        const SizedBox(height: AppSpacing.lg),
        SizedBox(
          width: double.infinity,
          child: FilledButton(
            onPressed: () => _close(PlatformFeeOutcome.dismissed),
            child: const Text('Close'),
          ),
        ),
      ],
    );
  }

  Widget _buildVerification(
    ThemeData theme,
    RazorpayVerificationResult verification,
  ) {
    if (verification.isConfirmed) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _buildNotice(
            theme,
            Icons.verified,
            verification.message.isNotEmpty
                ? verification.message
                : 'Payment received — your booking is confirmed.',
          ),
          const SizedBox(height: AppSpacing.md),
          if (verification.amount > 0)
            Text(
              'Amount paid: '
              '${AppFormatters.formatCurrencyWithDecimals(verification.amount)}',
              style: theme.textTheme.bodyMedium,
            ),
          if (verification.invoiceId != null) ...[
            const SizedBox(height: AppSpacing.xs),
            Text(
              'Invoice: ${verification.invoiceId}',
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ],
          const SizedBox(height: AppSpacing.lg),
          SizedBox(
            width: double.infinity,
            child: FilledButton(
              onPressed: () => _close(PlatformFeeOutcome.confirmed),
              child: const Text('Done'),
            ),
          ),
        ],
      );
    }

    if (verification.isRefund) {
      final processed = verification.isRefunded;
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _buildNotice(
            theme,
            Icons.assignment_return_outlined,
            verification.message.isNotEmpty
                ? verification.message
                : processed
                ? 'This booking could not be confirmed, so your payment has '
                      'been refunded to the original payment method.'
                : 'This booking could not be confirmed. Your refund is being '
                      'processed and will reach the original payment method '
                      'within 5–7 business days.',
          ),
          if (verification.refundId != null) ...[
            const SizedBox(height: AppSpacing.md),
            Text(
              'Refund reference: ${verification.refundId}',
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ],
          const SizedBox(height: AppSpacing.lg),
          SizedBox(
            width: double.infinity,
            child: FilledButton(
              onPressed: () => _close(PlatformFeeOutcome.refunded),
              child: const Text('Close'),
            ),
          ),
        ],
      );
    }

    // A response the app does not recognise: never claim the booking is
    // confirmed unless the server said so explicitly.
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _buildNotice(
          theme,
          Icons.info_outline,
          verification.message.isNotEmpty
              ? verification.message
              : 'The payment status could not be determined. Please check your '
                    'booking request in a moment.',
        ),
        const SizedBox(height: AppSpacing.lg),
        SizedBox(
          width: double.infinity,
          child: FilledButton(
            onPressed: () => _close(PlatformFeeOutcome.dismissed),
            child: const Text('Close'),
          ),
        ),
      ],
    );
  }

  /// A short explanation inside the payment sheet.
  Widget _buildNotice(ThemeData theme, IconData icon, String message) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(AppSpacing.md),
      decoration: BoxDecoration(
        color: theme.colorScheme.primaryContainer,
        borderRadius: BorderRadius.circular(AppBorderRadius.md),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, color: theme.colorScheme.onPrimaryContainer),
          const SizedBox(width: AppSpacing.sm),
          Expanded(
            child: Text(
              message,
              style: theme.textTheme.bodyMedium?.copyWith(
                color: theme.colorScheme.onPrimaryContainer,
              ),
            ),
          ),
        ],
      ),
    );
  }
}
