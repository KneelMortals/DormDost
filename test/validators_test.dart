import 'package:dormdost/core/utils/validators.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('AppValidators.validateEmail', () {
    test('accepts standard, plus-tagged, and academic/modern TLD emails', () {
      expect(AppValidators.validateEmail('student@gmail.com'), isNull);
      expect(AppValidators.validateEmail('student+pg@gmail.com'), isNull);
      expect(AppValidators.validateEmail('riya.sharma@iitd.ac.in'), isNull);
      expect(AppValidators.validateEmail('warden@campus.university'), isNull);
      expect(AppValidators.validateEmail('hostel@ststephens.college'), isNull);
      expect(AppValidators.validateEmail('admin@dormdost.online'), isNull);
    });

    test('rejects empty and malformed email addresses', () {
      expect(AppValidators.validateEmail(null), 'Email is required');
      expect(AppValidators.validateEmail('   '), 'Email is required');
      expect(
        AppValidators.validateEmail('not-an-email'),
        'Enter a valid email address',
      );
      expect(
        AppValidators.validateEmail('.leading@gmail.com'),
        'Enter a valid email address',
      );
      expect(
        AppValidators.validateEmail('trailing.@gmail.com'),
        'Enter a valid email address',
      );
      expect(
        AppValidators.validateEmail('double..dot@gmail.com'),
        'Enter a valid email address',
      );
      expect(
        AppValidators.validateEmail('user@domain.c'),
        'Enter a valid email address',
      );
    });
  });
}
