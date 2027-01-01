class AppConstants {
  static const String appName = 'DormDost';
  static const String appVersion = '1.0.17';

  /// Public support mailbox used by the Help & Support screen and the store
  /// listings.
  static const String supportEmail = 'support@dormdost.com';

  // ---------------------------------------------------------------------------
  // Payments
  // ---------------------------------------------------------------------------

  /// Percentage of the monthly rent charged as the platform fee.
  ///
  /// This is only the fallback; the server stores the live percentage and
  /// who pays it in `settings/platform`.
  static const double platformFeePercentage = 30;

  /// The canonical web address of the full privacy policy.
  static const String privacyPolicyUrl = 'https://dormdost.com/privacy-policy';

  /// The canonical web address of the full terms of service.
  static const String termsOfServiceUrl = 'https://dormdost.com/terms';

  /// A summary of the privacy policy shown inside the app.
  ///
  /// The complete, authoritative text is published at [privacyPolicyUrl];
  /// the dialog offers a button which opens it.
  static const String privacyPolicyText =
      'DormDost collects the information you give us and the data needed to '
      'run the service: your name, email address, optional phone number, '
      'role, optional gender, profile photo, saved rooms, postal PIN code, '
      'device location (used to find your area and distances to rooms), room '
      'listings and photos, join requests, messages with room owners and '
      'support, notifications and payment status.\n\n'
      'Your data is never sold. It is shared only with the service providers '
      'that run the app (Google Firebase and Razorpay), with room owners when '
      'needed for a booking or a chat, or when required by law. You can edit '
      'your profile or delete your account in the app; payment and '
      'transaction records may be kept where required for legal or '
      'operational purposes.\n\n'
      'Read the full policy at dormdost.com/privacy-policy or contact '
      '$supportEmail.';

  /// A summary of the terms of service shown inside the app.
  ///
  /// The complete, authoritative text is published at
  /// [termsOfServiceUrl]; the dialog offers a button which opens it.
  static const String termsOfServiceText =
      'Use DormDost honestly. Listings must be genuine, and the rent and '
      'details must match what you publish.\n\n'
      'A join request is confirmed after the room owner accepts it and the '
      'student pays the applicable platform fee shown in the app before '
      'payment. Rent is settled directly between the student and the room '
      'owner. Accounts that break these rules may be restricted or '
      'suspended.\n\n'
      'Read the full terms at dormdost.com/terms or contact $supportEmail.';

  static const int maxImageSize = 5 * 1024 * 1024; // 5MB
  static const int imageCompressionQuality = 80;
  static const int maxImagesPerRoom = 10;

  static const Duration debounceDuration = Duration(milliseconds: 300);
  static const Duration animationDuration = Duration(milliseconds: 250);

  static const List<String> amenities = [
    'WiFi',
    'AC',
    'Geyser',
    'Washing Machine',
    'Refrigerator',
    'TV',
    'Attached Bathroom',
    'Balcony',
    'Parking',
    'Security',
    'Power Backup',
    'Lift',
    'Furnished',
    'Meals',
    'Laundry',
    'Housekeeping',
  ];

  static const List<String> sortOptions = [
    'relevance',
    'distance',
    'lowest_rent',
    'highest_rent',
    'newest',
  ];

  static const Map<String, String> sortLabels = {
    'relevance': 'Relevance',
    'distance': 'Nearest first',
    'lowest_rent': 'Lowest Rent',
    'highest_rent': 'Highest Rent',
    'newest': 'Newest First',
  };

  /// The distance limits the student can pick in the search filters.
  ///
  /// The value is the radius in kilometres; `null` means "no limit".
  static const List<double?> distanceOptions = [null, 1, 2, 5, 10, 25, 50];

  /// The label of a distance filter option.
  static String distanceOptionLabel(double? km) {
    if (km == null) return 'Any distance';
    if (km < 1) return 'Under ${(km * 1000).round()} m';
    return 'Within $km km';
  }
}
