#!/bin/bash
# Installs the packed SDK in a new Expo app with the README's Expo line, and checks that the app
# type-checks, bundles for iOS and Android with either entry point, and gets the config plugin's
# settings. With a platform it also builds the native app (iOS needs a Mac with Xcode).
#
# Usage: scripts/check-app.sh <package.tgz> <Expo SDK: 54, or latest> [ios|android]
set -euo pipefail

README="$(cd "$(dirname "$0")/.." && pwd)/README.md"
TARBALL="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
TEMPLATE=blank-typescript
[ "$2" = latest ] || TEMPLATE="$TEMPLATE@sdk-$2"
PLATFORM="${3:-}"
export CI=1 EXPO_NO_TELEMETRY=1 LANG=en_US.UTF-8

cd "$(mktemp -d)"
npx --yes create-expo-app@latest app --yes --template "$TEMPLATE"
cd app

LINE="$(grep -m 1 '^npx expo install @datalyr/react-native expo-application' "$README")"
# shellcheck disable=SC2086 # one word per package
npx expo install ${LINE#npx expo install @datalyr/react-native }
npm install "$TARBALL"
# npm nests this one in a new Expo 52 app, with or without the SDK, where Expo cannot find it.
[ -d node_modules/expo-asset ] || npx expo install expo-asset

node -e "
  const fs = require('fs');
  const app = JSON.parse(fs.readFileSync('app.json', 'utf8'));
  app.expo.ios = { ...app.expo.ios, bundleIdentifier: 'com.example.app' };
  app.expo.android = { ...app.expo.android, package: 'com.example.app' };
  app.expo.plugins = [...(app.expo.plugins ?? []), ['@datalyr/react-native', { networks: ['meta'] }]];
  fs.writeFileSync('app.json', JSON.stringify(app));
"
for ENTRY in @datalyr/react-native @datalyr/react-native/expo; do
  cat > App.tsx <<APP
import { useEffect } from 'react';
import { Text } from 'react-native';
import { Datalyr } from '$ENTRY';

export default function App() {
  useEffect(() => {
    Datalyr.initialize({ apiKey: 'dk_example' }).catch(() => {});
  }, []);
  return <Text>App</Text>;
}
APP
  npx tsc --noEmit
  npx expo export --platform ios --platform android
done

npx expo prebuild --no-install
grep -q 'v9wttpbfk9.skadnetwork' ios/*/Info.plist || { echo 'The config plugin did not add the SKAdNetwork ids'; exit 1; }

case "$PLATFORM" in
  ios)
    (cd ios && pod install)
    WORKSPACE="$(ls -d ios/*.xcworkspace)"
    xcodebuild build -quiet -workspace "$WORKSPACE" -scheme "$(basename "$WORKSPACE" .xcworkspace)" \
      -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -configuration Release \
      ARCHS=arm64 ONLY_ACTIVE_ARCH=NO CODE_SIGNING_ALLOWED=NO
    ;;
  android)
    (cd android && ./gradlew --no-daemon -q :app:assembleRelease -PreactNativeArchitectures=x86_64)
    ;;
esac
echo "Expo SDK $2: all checks passed"
