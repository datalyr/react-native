#!/bin/bash
# Compiles the Android module's Java sources against React Native, Android and the two Google
# libraries, without Gradle or an app. Needs a JDK (17 or later) and ANDROID_HOME.
set -euo pipefail
cd "$(dirname "$0")/.."

REACT_NATIVE_VERSION="${REACT_NATIVE_VERSION:-0.76.9}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

ANDROID_JAR="$(ls "$ANDROID_HOME"/platforms/android-*/android.jar | sort -V | tail -n 1)"
CLASSPATH="$ANDROID_JAR"

# add <repository> <group path> <artifact> <version> [classifier]
add() {
  local aar="$WORK/$3.aar"
  curl -fsSL --retry 3 -o "$aar" "$1/$2/$3/$4/$3-$4${5:-}.aar"
  unzip -q -o "$aar" classes.jar -d "$WORK/$3"
  CLASSPATH="$CLASSPATH:$WORK/$3/classes.jar"
}
CENTRAL=https://repo1.maven.org/maven2
GOOGLE=https://dl.google.com/dl/android/maven2
# The two library versions are the ones in android/build.gradle.
INSTALL_REFERRER="$(sed -n "s/.*installreferrer:installreferrer:\([0-9.]*\)'.*/\1/p" android/build.gradle)"
ADS_IDENTIFIER="$(sed -n "s/.*play-services-ads-identifier:\([0-9.]*\)'.*/\1/p" android/build.gradle)"
add "$CENTRAL" com/facebook/react react-android "$REACT_NATIVE_VERSION" -release
add "$GOOGLE" com/android/installreferrer installreferrer "$INSTALL_REFERRER"
add "$GOOGLE" com/google/android/gms play-services-ads-identifier "$ADS_IDENTIFIER"
add "$GOOGLE" com/google/android/gms play-services-basement 18.4.0

mkdir "$WORK/out"
find android/src/main/java -name '*.java' -print0 |
  xargs -0 javac -proc:none -nowarn -source 17 -target 17 -classpath "$CLASSPATH" -d "$WORK/out"
echo "Android module compiles against React Native $REACT_NATIVE_VERSION"
