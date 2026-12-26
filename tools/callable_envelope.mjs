// The version/platform envelope the Flutter client sends with every callable
// call (see lib/firebase/functions/functions_service.dart and
// functions/src/appCheck.ts).
//
// The production server gate refuses older or unversioned clients once
// MIN_APP_VERSION is set, so every direct probe, walkthrough helper and
// disposable-account helper must wrap its payload exactly like the app. The
// client version is read from pubspec.yaml so the tools always identify as
// the build currently in the repository.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readClientVersion() {
  const pubspec = fs.readFileSync(path.join(ROOT, 'pubspec.yaml'), 'utf8');
  const match = pubspec.match(/^version:\s*([0-9]+\.[0-9]+\.[0-9]+)/m);
  if (!match) {
    throw new Error('Could not read the app version from pubspec.yaml');
  }
  return match[1];
}

export const CALLABLE_CLIENT_VERSION = readClientVersion();

export const CALLABLE_CLIENT_PLATFORM =
  String(process.env.STAYSERVE_CALLABLE_PLATFORM || 'android')
    .trim()
    .toLowerCase() || 'android';

/** The JSON body of a Firebase HTTPS callable request, with the envelope. */
export function callableRequestBody(
  data = {},
  platform = CALLABLE_CLIENT_PLATFORM,
) {
  return {
    data: {
      __stayserve: {
        clientVersion: CALLABLE_CLIENT_VERSION,
        platform,
      },
      data,
    },
  };
}
