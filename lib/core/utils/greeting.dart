/// Returns the greeting that fits the time of day of [now].
String greetingForTime(DateTime now) {
  if (now.hour < 12) return 'Good morning';
  if (now.hour < 17) return 'Good afternoon';
  return 'Good evening';
}

/// The first word of a name — everything else is left out of the greeting.
String firstNameOf(String? name) {
  final trimmed = (name ?? '').trim();
  if (trimmed.isEmpty) return '';
  return trimmed.split(RegExp(r'\s+')).first;
}

/// The line at the top of the student home screen.
///
/// Without a name there is nothing to personalise, so the screen simply
/// welcomes the student instead of showing a bare "Good evening,".
String homeGreeting(DateTime now, String? name) {
  final first = firstNameOf(name);
  final greeting = greetingForTime(now);
  if (first.isEmpty) return 'Welcome to DormDost';
  return '$greeting, $first';
}
