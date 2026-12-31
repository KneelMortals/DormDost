// ignore_for_file: subtype_of_sealed_class
// The narrow fakes below implement the sealed Firestore / Functions
// interfaces on purpose, like the other repository tests in this suite.
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth_mocks/firebase_auth_mocks.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:dormdost/firebase/functions/functions_service.dart';
import 'package:dormdost/firebase/messaging/conversation_repository.dart';

class _FakeFirestore implements FirebaseFirestore {
  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnimplementedError('Firestore is not available in the test');
}

class _FakeFirebaseFunctions implements FirebaseFunctions {
  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnimplementedError('Functions are not available in the test');
}

class _FakeCallableResult implements HttpsCallableResult<dynamic> {
  _FakeCallableResult(this.data);

  @override
  final dynamic data;

  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

class _RecordingFunctionsService extends FunctionsService {
  _RecordingFunctionsService(this.responses) : super(_FakeFirebaseFunctions());

  final Map<String, Map<String, dynamic>> responses;
  final List<String> calls = [];

  @override
  Future<HttpsCallableResult<dynamic>> callFunction(
    String name, {
    Map<String, dynamic>? parameters,
  }) async {
    calls.add(name);
    final response = responses[name];
    if (response == null) throw Exception('Unexpected callable: $name');
    return _FakeCallableResult(response);
  }
}

ConversationRepository _repository(_RecordingFunctionsService functions) {
  return ConversationRepository(
    firestore: _FakeFirestore(),
    auth: MockFirebaseAuth(
      signedIn: true,
      mockUser: MockUser(uid: 'student-1', email: 'student-1@example.test'),
    ),
    functions: functions,
  );
}

Map<String, dynamic> _openResponse({String? requestId}) => <String, dynamic>{
  'conversationId': 'owner-1_student-1',
  'peerId': 'owner-1',
  'peerName': 'Meera Nair',
  'peerRole': 'owner',
  'roomId': 'room-1',
  'roomTitle': 'Sunny PG',
  'requestId': requestId,
  'blockedByMe': false,
  'blockedMe': true,
  'canSend': false,
};

Map<String, dynamic> _detailsResponse() => <String, dynamic>{
  ..._openResponse(),
  'peerName': 'Server Owner',
  'blockedByMe': true,
  'blockedMe': false,
  'canSend': false,
};

void main() {
  group('openConversation metadata seed', () {
    test(
      'the next chat metadata read reuses the verified open result',
      () async {
        final functions = _RecordingFunctionsService({
          'openConversation': _openResponse(),
          'getConversationInteractionDetails': _detailsResponse(),
        });
        final repository = _repository(functions);

        final opened = await repository.openConversation(
          'owner-1',
          roomId: 'room-1',
        );
        expect(opened.conversationId, 'owner-1_student-1');

        final seeded = await repository.getConversationInteractionDetails(
          'owner-1_student-1',
          roomId: 'room-1',
        );
        expect(seeded.peerName, 'Meera Nair');
        expect(seeded.roomTitle, 'Sunny PG');
        expect(seeded.blockedMe, isTrue);
        expect(seeded.blockedByMe, isFalse);
        expect(seeded.canSend, isFalse);
        expect(functions.calls, ['openConversation']);

        // The seed is one-shot: an invalidation or refresh asks the server.
        final refreshed = await repository.getConversationInteractionDetails(
          'owner-1_student-1',
          roomId: 'room-1',
        );
        expect(refreshed.peerName, 'Server Owner');
        expect(refreshed.blockedByMe, isTrue);
        expect(functions.calls, [
          'openConversation',
          'getConversationInteractionDetails',
        ]);
      },
    );

    test('the seed is bound to the exact conversation context', () async {
      final functions = _RecordingFunctionsService({
        'openConversation': _openResponse(requestId: 'req-1'),
        'getConversationInteractionDetails': _detailsResponse(),
      });
      final repository = _repository(functions);

      await repository.openConversation(
        'owner-1',
        roomId: 'room-1',
        requestId: 'req-1',
      );

      // Another context (or another conversation) does not consume the seed.
      final otherContext = await repository.getConversationInteractionDetails(
        'owner-1_student-1',
        roomId: 'room-1',
        requestId: 'req-2',
      );
      expect(otherContext.peerName, 'Server Owner');
      final otherConversation = await repository
          .getConversationInteractionDetails(
            'other_conversation',
            roomId: 'room-1',
            requestId: 'req-1',
          );
      expect(otherConversation.peerName, 'Server Owner');

      final seeded = await repository.getConversationInteractionDetails(
        'owner-1_student-1',
        roomId: 'room-1',
        requestId: 'req-1',
      );
      expect(seeded.peerName, 'Meera Nair');
      expect(seeded.requestId, 'req-1');
      expect(functions.calls, [
        'openConversation',
        'getConversationInteractionDetails',
        'getConversationInteractionDetails',
      ]);
    });
  });
}
