class AppConstants {
  static const String appName = 'DormDost';
  static const String appVersion = '1.0.10';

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

  /// The privacy policy shown inside the app.
  ///
  /// The same wording is published on the web page of the app, so the
  /// account holder reads one text and not two.
  static const String privacyPolicyText =
      'DormDost only stores the data you give us: your name, email address, '
      'optional phone number, your listings and the requests you send. '
      'Your data is never sold, and deleting your account removes it '
      'permanently.';

  /// The terms of service shown inside the app.
  static const String termsOfServiceText =
      'Listings must be genuine and the rent must match what you publish. '
      'Platform fees are charged only after a student joins a room, and a '
      'booking is confirmed once the payment has been received.';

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
