// ignore_for_file: subtype_of_sealed_class
// The narrow fake Firestore below implements the sealed Firestore interfaces
// on purpose, like the other repository fakes in this suite.
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth_mocks/firebase_auth_mocks.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:dormdost/firebase/functions/functions_service.dart';
import 'package:dormdost/firebase/messaging/conversation_repository.dart';

class _FakeFirestore implements FirebaseFirestore {
  _FakeFirestore(this.conversation);

  final Map<String, dynamic> conversation;
  final List<Map<String, dynamic>> writes = [];

  @override
  dynamic noSuchMethod(Invocation invocation) => throw UnimplementedError(
    'Unexpected Firestore call: ${invocation.memberName}',
  );

  @override
  CollectionReference<Map<String, dynamic>> collection(String collectionPath) {
    return _FakeCollectionReference(this, collectionPath);
  }

  @override
  Future<T> runTransaction<T>(
    TransactionHandler<T> transactionHandler, {
    Duration timeout = const Duration(seconds: 30),
    int maxAttempts = 5,
  }) {
    return transactionHandler(_FakeTransaction(this));
  }
}

class _FakeCollectionReference
    implements CollectionReference<Map<String, dynamic>> {
  _FakeCollectionReference(this._firestore, this.path);

  final _FakeFirestore _firestore;
  @override
  final String path;

  @override
  DocumentReference<Map<String, dynamic>> doc([String? documentId]) {
    return _FakeDocumentReference(
      _firestore,
      "$path/${documentId ?? 'auto-id'}",
    );
  }

  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnimplementedError('Unexpected collection call');
}

class _FakeDocumentReference
    implements DocumentReference<Map<String, dynamic>> {
  _FakeDocumentReference(this._firestore, this.path);

  final _FakeFirestore _firestore;
  @override
  final String path;

  @override
  String get id => path.split('/').last;

  @override
  Future<DocumentSnapshot<Map<String, dynamic>>> get([
    GetOptions? options,
  ]) async {
    if (path == 'conversations/conv-1') {
      return _FakeDocumentSnapshot<Map<String, dynamic>>(
        _firestore.conversation,
      );
    }
    return _FakeDocumentSnapshot<Map<String, dynamic>>(null);
  }

  @override
  CollectionReference<Map<String, dynamic>> collection(String collectionPath) {
    return _FakeCollectionReference(_firestore, '$path/$collectionPath');
  }

  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnimplementedError('Unexpected document call');
}

class _FakeDocumentSnapshot<T> implements DocumentSnapshot<T> {
  _FakeDocumentSnapshot(this._data);

  final Object? _data;

  @override
  bool get exists => _data != null;

  @override
  T? data() => _data as T?;

  @override
  String get id => 'conv-1';

  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnimplementedError('Unexpected snapshot call');
}

class _FakeTransaction implements Transaction {
  _FakeTransaction(this._firestore);

  final _FakeFirestore _firestore;

  @override
  Future<DocumentSnapshot<T>> get<T extends Object?>(
    DocumentReference<T> documentReference,
  ) async {
    final snapshot = await documentReference.get();
    return _FakeDocumentSnapshot<T>(snapshot.data());
  }

  @override
  Transaction set<T>(
    DocumentReference<T> documentReference,
    T data, [
    SetOptions? options,
  ]) {
    _firestore.writes.add({
      'path': documentReference.path,
      'data': data,
      'options': options,
    });
    return this;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnimplementedError('Unexpected transaction call');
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

class _FakeFunctionsService extends FunctionsService {
  _FakeFunctionsService() : super(_FakeFirebaseFunctions());

  @override
  Future<HttpsCallableResult<dynamic>> callFunction(
    String name, {
    Map<String, dynamic>? parameters,
  }) async {
    return _FakeCallableResult(<String, dynamic>{});
  }
}

ConversationRepository _repository(_FakeFirestore firestore, String uid) {
  return ConversationRepository(
    firestore: firestore,
    auth: MockFirebaseAuth(
      signedIn: true,
      mockUser: MockUser(uid: uid, email: '$uid@example.test'),
    ),
    functions: _FakeFunctionsService(),
  );
}

void main() {
  group('message unread counters', () {
    test(
      'the first message of a fresh conversation seeds both counters',
      () async {
        final firestore = _FakeFirestore({
          'conversationId': 'conv-1',
          'participantIds': ['owner-1', 'student-1'],
          'unreadCount': <String, dynamic>{},
        });

        await _repository(firestore, 'student-1').sendMessage(
          conversationId: 'conv-1',
          receiverId: 'owner-1',
          content: 'Hello owner',
        );

        final conversationWrite = firestore.writes.singleWhere(
          (write) => write['path'] == 'conversations/conv-1',
        );
        final data = conversationWrite['data'] as Map<String, dynamic>;
        expect(data['unreadCount'], {'owner-1': 1, 'student-1': 0});
        expect(data['lastMessage'], 'Hello owner');
        expect(
          firestore.writes.where(
            (write) => write['path'].toString().startsWith(
              'conversations/conv-1/messages/',
            ),
          ),
          hasLength(1),
        );
      },
    );

    test(
      'a missing sender counter is added without resetting the receiver',
      () async {
        final firestore = _FakeFirestore({
          'conversationId': 'conv-1',
          'participantIds': ['owner-1', 'student-1'],
          'unreadCount': {'owner-1': 2},
        });

        await _repository(firestore, 'student-1').sendMessage(
          conversationId: 'conv-1',
          receiverId: 'owner-1',
          content: 'Follow up',
        );

        final conversationWrite = firestore.writes.singleWhere(
          (write) => write['path'] == 'conversations/conv-1',
        );
        final data = conversationWrite['data'] as Map<String, dynamic>;
        expect(data['unreadCount'], {'owner-1': 3, 'student-1': 0});
      },
    );

    test('existing counters of both participants are preserved', () async {
      final firestore = _FakeFirestore({
        'conversationId': 'conv-1',
        'participantIds': ['owner-1', 'student-1'],
        'unreadCount': {'owner-1': 2, 'student-1': 4},
      });

      await _repository(firestore, 'student-1').sendMessage(
        conversationId: 'conv-1',
        receiverId: 'owner-1',
        content: 'Another message',
      );

      final conversationWrite = firestore.writes.singleWhere(
        (write) => write['path'] == 'conversations/conv-1',
      );
      final data = conversationWrite['data'] as Map<String, dynamic>;
      expect(data['unreadCount'], {'owner-1': 3, 'student-1': 4});
    });
  });
}
