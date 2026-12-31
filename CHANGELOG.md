# Changelog

All notable changes to the DATALYR React Native SDK will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.12.0] - 2026-12-30

Minor version. More installs are tied to their ad when the first try gets no answer. No public function went away and there is no new setting. Read the upgrade notes below.

### Added
- iOS: `$asa_attribution`, sent once when Apple Search Ads answers after `app_install` went out. It carries the same `asa_*` fields. Not sent once a signed-in user has logged out.
- Android: `$install_referrer`, sent once per install when Google Play answers after `app_install` went out. It carries the same fields. Not for users who installed before the app had the SDK, and not sent once a signed-in user has logged out. Its event id is fixed per install, so a repeat counts once. DATALYR stores it as an ad touch for later purchases and trials. The `app_install` that was already sent stays without its ad, in reports and in the install sent to ad platforms.

### Changed
- iOS: an install lookup that got no usable answer is asked again when the network returns or the app comes forward. Only in the first hour after the install, at least 30 seconds apart, and only while one of the three attempts per install stays free for a later launch. The one immediate retry after a timeout does not wait the 30 seconds. `initialize()` does not wait for either.
- iOS: `deferredLookupTimeoutRetry` is on by default. Set it to `false` to turn it off.
- iOS: without a connection the install lookup is not sent and costs no attempt.
- iOS: Apple Search Ads is asked up to three times, 5 seconds apart, when Apple answers 404. App start waits for the first try only. This needs a new native build.
- Android: after an error Google Play is asked twice more in the background, about 2 and 6 seconds later. Its answer is stored and used on later launches: on `app_install` and `$install_referrer` as below, on other events until 90 days after the install or until a signed-in user logs out. Google Play is not asked again for the next user.
- Android: Google Play's answer is sent as one set. On `app_install` and `$install_referrer` it replaces stored attribution when it has a click id or a non-organic UTM. On other events it only fills in when no click id, UTM, `lyr` tag or ad id is stored. Properties you pass to an event still win.
- Android: `getInstallReferrer` of the native module now rejects with a reason instead of resolving `null`. The SDK handles both, so older JavaScript and older native code keep working. This needs a new native build.
- Android: `getPlayInstallReferrer()` returns `null` 90 days after the install, and once a signed-in user has logged out.
- `appleSearchAdsIntegration.hasFetched()` is true only when Apple has answered, not after a failure.
- iOS: when an install lookup finds no match and the server asks for it, the SDK sends one extra request over IPv4. The answer goes with the `$attribution_match` event and is used to match the install to its ad tap. This follows the workspace's install-matching setting. App start does not wait for it. This needs a new native build; without it nothing extra is sent.
- iOS: the install lookup always sends `install_time`, the time of the install's first SDK launch.

### Deprecated
- `ipEchoHost` is no longer used. The option stays in the types and is ignored, and the request it turned on is gone.

### Fixed
- iOS: a web match counts as answered only after its event is stored, so an app that is closed in between does not lose it. A match that is sent again has the same event id.
- iOS: a web match that arrives after `reset()` is no longer given to the next user when a signed-in user logged out. It is sent once for the user who asked. After `reset()`, a lookup that may have reached the server is not asked again.

### Upgrade notes
- Update the package and make a new native build (`pod install` in a bare app, a new development or store build with Expo). An over-the-air update alone is not enough: the parts that need new native code then stay off.
- Remove `ipEchoHost` if you set it.
- Test before you release: a first install, sign-in, sign-out and a purchase.
- Coming from an older version: also read the upgrade notes of [1.11.0](#1110---2026-12-23) and the install change of [1.9.0](#190---2026-11-25).

## [1.11.0] - 2026-12-23

Minor version. No public function changed or went away. Read the upgrade notes below.

### Fixed
- Events that wait to be sent are no longer lost on `destroy()` or when the SDK is initialized again.
- Sending no longer stops after the phone's clock was set back, after an answer that never ends, or on a network that blocks the phone's internet check.
- A property that cannot be sent (a circular object, a BigInt, a getter that throws) is left out. The event is sent, and `identify()` still identifies the user.
- `initialize()` no longer waits without end for a system service. Each gets 10 seconds.
- Android: the app no longer crashes when the Play Store connection is lost while the install referrer is read.
- Bare React Native: events carry the real app version, build, app id, device model and carrier. They were placeholders, also with `react-native-device-info` installed.
- `session_end` reports the real length and counts after the app was closed, with the id and time of the session that ended.
- `reset()` and an account switch change the user, the ids and the session at one moment, also when they are not awaited or happen during start-up.
- `identify()` or `track()` right after `reset()` belongs to the next user, whether or not the app waits for `reset()`.
- An event just before the app is active again after a long time (a link, a push) no longer continues the old session.
- iOS: SKAdNetwork registration no longer sets a conversion value back to 0. `trackInitiateCheckout()`, `trackCompleteRegistration()` and `trackLead()` set a conversion value.
- `@datalyr/react-native/expo` can be imported with Expo SDK 52 and with React Native before 0.79.
- TypeScript uses the package's type declarations, not its source. Expo apps no longer see a warning about `react-native-device-info`.

### Changed
- `maxQueueSize` is 1,000 by default (was 100). When the queue is full, ordinary events make room before installs, revenue events, `$identify` and `$alias`.
- The queue is stored in pages, at most 2 MB in all. Events stored by an older version are loaded. An older version reads only the first 50 after a downgrade.
- `reset()` and an account switch end the session and start a new one.
- User properties over 110,000 bytes are not used.
- The iOS privacy manifest also declares "Name", which `identify()` sends when you pass one. Check your App Store privacy answers if you do.

### Upgrade notes
- Session length averages and reports by app version change after the update, because both now hold real values.
- iOS apps with a `skadTemplate`: check the conversion values 16 and 32 in your ad network's settings.

## [1.10.0] - 2026-12-16

Minor version. Every new option is off by default: with no config change the SDK behaves as 1.9.0.

### Added
- `ipEchoHost` config option (default unset = off), iOS install lookup. When set, and the install lookup answers a miss that carries `install_alt_ip_shadow: true`, the SDK asks that IPv4-only host once per install (`GET /attribution/ip-echo`, 3 s limit, no API key or identifier sent) for a server-signed token naming the device's IPv4 address, and attaches it as `ip_v4_token` to the `$attribution_match` miss event. Never after an ATT refusal (`att_not_authorized`), never on a match, and `initialize()` never waits for it. The SDK never reads or sends a raw IP.
- When `ipEchoHost` is set (the same opt-in as the IP echo; default unset = not sent, and the lookup body is unchanged), the install lookup (`POST /attribution/deferred-lookup`) also sends `install_time`: the install's first SDK launch as ISO 8601 UTC with milliseconds, on the first lookup and on every retry.
- `appAccountToken()` (instance and static): a UUID string the app can pass as the App Store `appAccountToken` purchase option. It is the UUID inside the install's anonymous id (`anon_<UUID>`), so it maps back to the id every event carries; it changes when `reset()` rotates the anonymous id. The SDK makes no purchase call.
- `deferredLookupTimeoutRetry` config option (default false), iOS install lookup: a lookup that times out within the first hour after install is sent once more in the background after `app_install`, as the iOS SDK does. The retry spends no lookup attempt; its outcome event carries `timeout_retry: true`.

## [1.9.0] - 2026-11-25

Minor version. Read the install change below before upgrading.

### Added
- `Datalyr.getPlayInstallReferrer()` on the bare React Native static facade (the instance and the Expo facade already had it).
- Every event the SDK gives up on is counted, persisted across launches, by reason: `rejected` (final 4xx), `dead_letter_full` (the 100-entry dead-letter store pushed out its oldest), `dead_letter_expired` (replayed 3 times or older than 7 days). Read them in `getStatus().queueStats.dropped`. `queueStats.retryInMs` shows the current backoff.

### Changed
- `uuid` is now `^11.1.1` (was `^10.0.0`). This clears the one production advisory. The SDK only uses `v4()`; ids keep the same format. `@types/uuid` is gone, since uuid 11 ships its own types.
- The Expo modules the SDK loads are now declared as optional peer dependencies: `expo-application`, `expo-device`, `expo-network`, `expo` and `@expo/config-plugins` (Expo SDK 52 or later, the same floor as `expo-modules-core`). Your package manager now warns about a version it cannot work with. Nothing is installed for you. The unused `expo-tracking-transparency` entry is removed. `expo-router` is not declared: npm checks an optional peer against its newest version even when it is not installed, and expo-router's own peers then conflict with an older Expo SDK (`ERESOLVE`). The SDK loads it only when you use the Expo Router screen-tracking hook.
- `debug: true` now turns on the SDK's debug logs in a release build. Before, they printed only in a development build (`__DEV__`) and the option did nothing else.
- SKAdNetwork and AdAttributionKit success messages, and failed Apple Search Ads, advertiser-info and Play Install Referrer lookups in the native bridge, now log only when debug logging is on (`__DEV__` or `debug: true`). Warnings for a missing native module and failed SKAdNetwork updates are unchanged.
- iOS: `setPostbackEnvironment` no longer writes an `NSLog` line; the JS side logs the result when debug logging is on.
- The error thrown by `initialize()` without an `apiKey` no longer names a version.
- The deferred web-to-app install lookup (`POST /attribution/deferred-lookup`) now sends the SDK's `anonymous_id`, so the server can record an ad-click claim as owned by this install and recognise the install's own retries.
- A failed install lookup now reports why on its `$attribution_match` event (`reason: request_failed`): `error_class` (`timeout`, `network`, `http_4xx`, `http_5xx`, `http_other`, `decode`), `elapsed_ms`, and `http_status` for HTTP failures. HTTP and unparseable-body failures used to send no event; they now send this one. Retry behaviour is unchanged.
- The bare React Native build and the Expo build now run one shared SDK core (`src/sdk-core.ts`); only the platform utilities differ (`utils.ts` vs `utils-expo.ts`). Public API and exports of `@datalyr/react-native` and `@datalyr/react-native/expo` are unchanged, and the bare build sends exactly what it sent before (pinned by `tests/payload-parity.test.ts`).
- Expo build: `trackAddPaymentInfo()` without an argument now sends `success: true`, as the bare build does (it sent no `success`). Startup now runs as in the bare build: ids, persisted user, attribution and journey in parallel, and network monitoring awaited with the platform integrations, so no `$network_status_change` is sent at startup and events at an offline launch wait in the queue. The Expo build still sends `Platform.OS` as is and no default currency on `trackAddToCart` / `trackInitiateCheckout`; those differences are intended.

### Deprecated
- `getDeferredAttributionData()` (instance and static, bare and Expo) and the `DeferredDeepLinkResult` type. It always returns `null`; deferred web attribution is applied at install and is part of `getAttributionData()`.
- `HttpClient.testConnection()`. The SDK does not use it.

### Removed
- Internal code that was never called: the private deferred deep link handlers in both entry points, the unused `src/utils-interface.ts` (not exported) and a commented-out AppState block.

### Fixed
- Expo: an app without `expo-router` can now bundle `@datalyr/react-native/expo`. The entry's lazy `require('expo-router')` had no try/catch, so Metro could not treat it as optional and stopped with `Unable to resolve module expo-router` (also in 1.8.0). Now only `useDatalyrScreenTracking()` needs expo-router, and without it the hook throws a clear error.
- iOS: the SDK now chooses the host for each event when it sends it, not when it builds it. An event goes to `tracking.datalyr.com` (the tracking domain in the SDK's privacy manifest) only when it carries the advertising id (IDFA) and tracking is allowed at send time (and was already allowed when the app started; see the next point). Otherwise it goes to the normal host, with `idfa` and `alart` removed and `att_status` / `advertiser_tracking_enabled` set to the status at send time. If the tracking host cannot be reached or answers an HTTP error twice in a row for one event, that event is sent to the normal host without its IDFA, and other IDFA events then skip the tracking host for 10 minutes. So an event built while tracking was allowed can no longer hold the queue after tracking is turned off. Android is unchanged.
- iOS: after the user allows tracking, the advertising id is sent from the next app launch. In the launch where the user taps Allow, events go to the normal host at once without it (`att_status` still reads 3). On the next launch the SDK sends `$att_status` once (`resent: true`) with the IDFA, under one fixed event id per grant, so a kill during that launch cannot count it twice. `alart` without an IDFA follows the same rule: tracking host or removed, never on the normal host.
- Why: in apps where iOS enforces tracking domains, requests to `tracking.datalyr.com` are refused until tracking is allowed and the app has started again. iOS enforces the list in the app's Info.plist. Xcode copies an SDK's list there for a Swift package. It does not copy this SDK's list, which CocoaPods installs as a resource bundle. So in a React Native or Expo app the host is refused only if the app lists it in its own Info.plist. The rules above deliver events in both cases.
- Events are no longer dead-lettered by a server outage. A 5xx (503 included), 429, 408, a timeout or a network error keeps the event in the queue with the same `eventId`, uses none of its retry budget, and backs the whole queue off (5 s doubling to 5 minutes with 0.5x to 1.0x jitter; never sooner than the server's `Retry-After`, honoured up to 10 minutes, plus 0 to 25% jitter). Before, three failed flushes (about 1 to 2 minutes of 5xx or 429) moved events to the dead-letter store, and a timeout (`Aborted`) was not recognised as a connectivity failure.
- `Retry-After` is now honoured on 5xx answers (ingest answers 503 with `Retry-After` when the fault is its own), not only on 429 and 408. A `Retry-After` longer than 30 s is no longer cut short in-request.
- Any 2xx is a delivered event, whatever its body. Ingest answers 204 with no body for a filtered event; that used to count as a failed send and re-send the event.
- A final refusal (400, 415, 422) drops the event at once and counts it, instead of re-sending it on three flushes and then replaying it from the dead-letter store. Other 4xx answers (403 and 404 included, which a firewall or captive proxy can give), 401 (10-minute hold) and 413 (parked permanently) keep their existing paths.
- Un-awaited `track()` calls can no longer push the queue past `maxQueueSize` or lose events: the limit is enforced with no await between push and eviction, writes to the dead-letter store run one at a time, and a dead-letter replay never fills the queue past its limit (the rest stays dead-lettered for the next replay).
- When a flush stops on a temporary failure, the events it already delivered are removed from disk at once.

### Install change
- `@react-native-async-storage/async-storage` (1.17 or later, or 2.x) and `react-native-get-random-values` (1.11 or later, or 2.x) are now peer dependencies, not dependencies. Install them in your app:
    - Bare React Native: `npx install-expo-modules@latest`, then `npx expo install @datalyr/react-native expo-modules-core @react-native-async-storage/async-storage react-native-get-random-values`, then `cd ios && pod install`. Run `install-expo-modules` first: it adds the Expo SDK that matches your React Native, and `npx expo install` then picks versions for it. A plain `npm install` takes the newest `expo-modules-core` (and AsyncStorage 3.x), which an older Expo SDK cannot use.
    - Expo: `npx expo install @datalyr/react-native expo-application expo-device expo-network @react-native-async-storage/async-storage react-native-get-random-values`

  Both are native modules. React Native CLI autolinking links only the packages listed in the app's own `package.json`, and Expo before SDK 54 does the same, so as nested dependencies they could load without their native code. An app that already lists both needs no change. AsyncStorage 3.x is not supported yet (it renames `multiRemove` to `removeMany`).

  `react-native-get-random-values` 2.x works only on React Native 0.81 or later with the New Architecture on (Expo SDK 54 or later with it on). On an older React Native, or with the New Architecture off, install `react-native-get-random-values@^1`. On React Native older than 0.81, npm refuses 2.x (`ERESOLVE`); with the New Architecture off, 2.x installs without a warning, but its iOS native module is registered only for the New Architecture, so the SDK fails at start and sends no events. `npx expo install` picks the version your Expo SDK expects (1.11 for Expo SDK 52 to 57, 2.x for SDK 58).

  Bare apps on Expo SDK 53 or 54 (React Native 0.78 to 0.81): `install-expo-modules` does not add `bindReactNativeFactory(factory)` to `AppDelegate.swift`, and the app crashes at start without it. Add it after `reactNativeFactory = factory` (Expo's manual installation steps show it).


## [1.8.0] - 2026-10-30

### Changed
- The first SDK launch on a device is now classified before the SDK creates any id. The test is whether a run of the app already happened here:
    - iOS: app folders and files (WebKit, Cookies, HTTPStorages, the URL cache, the preferences plist, the top level of Documents and Application Support) were created before this process started. StoreKit 2 `AppTransaction` (iOS 16+, production only, 3 s hard cap, never `refresh()`) and the app bundle's date against the data container's are cross-checks.
    - Android: `PackageInfo` `lastUpdateTime` is later than `firstInstallTime`, and app files predate this process.
  The class is stored, so a kill before the event is queued re-fires the same class. This also fixes a race: a kill between id creation and the install marker used to turn a real install into a silent upgrade.
- An existing user who updated into a build with the SDK no longer sends `app_install`. That launch sends `$sdk_first_launch_existing` with `install_type: existing_user`, `detection_method` and a coarse `prior_install_age`. It carries no click ids, UTMs, Play referrer or Search Ads data. Devices that ran an older DATALYR build without the marker also send this event now, instead of nothing.
- `app_install` now carries `install_type` (`new`, `reinstall` or `unknown`) and `detection_method`. An earlier run less than a day before this launch is `unknown`, and is still sent like an install: this covers apps that start the SDK only after consent or login.
- Android: a second install marker lives in `noBackupFilesDir`, which Auto Backup never restores. A restored DATALYR state on a fresh install (a reinstall, or a new phone, set up in the last 30 days and never updated in place) now sends `app_install` with `install_type: reinstall`. Before, it sent nothing. The restored click ids, UTMs, journey and lookup state belong to the old install and are cleared first. An upgrade into 1.8.0 (including a phone move made on an older SDK) only gets the new marker. On later launches the check reads only the marker and the install times, with no file scan.
- For an existing user, the deferred web-to-app IP lookup is marked resolved and never runs.

### Added
- `existingUserHint` config option: a function the app can use to say whether the person already used the app before it shipped DATALYR (for example a stored login token). It is read once, on the first SDK launch only. Only `true` changes the result; `false` and `null` leave the decision to the device signals. It runs during `initialize()`, so keep it cheap and free of UI work.
- Native `getInstallSignals()` on iOS and Android, plus Android `getRestoreSignals()` and `writeInstallMarker()`. `InstallClassification` / `InstallType` types are exported. With an older native build (no rebuild) the launch is labelled `unknown` and sent as before.

### Privacy
- The iOS privacy manifest declares `NSPrivacyAccessedAPICategoryFileTimestamp` with reason `C617.1` (timestamps of files inside the app container). Raw dates never leave the device; only the age bucket does.

## [1.7.24] - 2026-10-29

Never published to npm (the changes shipped in 1.8.0).

### Added
- `alias(newUserId)` while a provisional id is current (and no explicit `previousId`) is a plain sign-in: it runs the no-reset identify and sends no `$alias`, because the server merges any `$alias` without the guest→account guards.
- `identify(userId, properties, { provisional: true })` (instance and static, bare and Expo) for an app's own pre-login (guest) id. While a provisional id is the current user, every event (including `$identify` and `app_install`) carries `$provisional_user_id: true`. The marker is SDK-owned: a `$provisional_user_id` passed in properties is dropped. A provisional identify is ignored while a signed-in user is current (it never resets). The next real `identify()` replaces it without the account-switch reset (same device ids, attribution and session); replacing one provisional id with another does not reset either. The flag is stored bound to the user id (`@datalyr/user_id_provisional` = `provisional:<hash of the id>`, so a stale flag never marks a different, real user) and survives a restart; `reset()` clears it. No `$alias` is sent.
- `syncRevenueCatAttributes(handler)` and `syncSuperwallAttributes(handler)` (instance and static, bare and Expo). The handler receives `getRevenueCatAttributes()` / `getSuperwallAttributes()` once `initialize()` has finished and again, once per call, after every `reset()`, after an `identify()` that sent `$identify`, switched accounts or merged web attribution, and after `bindProviderIdentity()`. Calls run on a microtask after the DATALYR method completes. Before, `datalyr_id` set once at launch went stale after `reset()` rotated the anonymous id. Returns an unsubscribe function; registering again replaces the handler; handler errors are logged, never thrown. On login call `Purchases.logIn()` / `Superwall.shared.identify()` first, then `Datalyr.identify()`; on logout call `Purchases.logOut()` / `Superwall.shared.reset()` first, then `Datalyr.reset()`.
- `bindProviderIdentity()` knows the `iclosed`, `commas`, `hubspot` and `calendly` namespaces (13 in all, matching the server). One list is shared by both entry points.

### Changed
- The redundant-identify hash includes the provisional flag (appended only for provisional ids, so existing signed-in users do not re-send `$identify` after the update).

### Fixed
- Docs: RevenueCat's DATALYR id key is `datalyr_id` (un-prefixed), not `$datalyrId`; `datalyr_id` is the anonymous id, not the visitor id.

## [1.7.23] - 2026-10-13

### Added
- The deferred install lookup (iOS) sends the current ATT status as `att_status` (0 notDetermined, 1 restricted, 2 denied, 3 authorized), read from the native module right before the request. Omitted on Android and when the native module is unavailable.
- A workspace can match iOS installs only when ATT is authorized. The server then answers `{found: false, reason: 'att_not_authorized'}`. The SDK treats that as "not yet": the lookup stays open, the attempt is not counted, and `$attribution_match` with that reason is sent at most once per launch.
- The lookup runs again once ATT is authorized: after `updateTrackingAuthorization()`, and when the app returns to the foreground (the SDK re-reads the ATT status then). Only after the server declined that lookup for ATT (not after other open states such as an early `no_candidates` or a failed request, which keep their next-launch retry), only inside the 7-day window, while the lookup is unanswered and attempts remain; only one lookup runs at a time.
- iOS without the native module (Expo Go, missing pods) has no ATT status to send. After the server declines a lookup for ATT in that state, the SDK stops asking (no attempts spent) until a build with the native module reports a status.
- iOS refreshes advertiser info (IDFA, ATT status) every time the app becomes active, so later events carry the current values.

### Changed
- Device context is sent as `properties.device_context` instead of `properties.fingerprint`. Ingest reads both, so older builds keep working.
- The device id in the device context (`deviceId`, stored by ingest as `fingerprint_hash`) is now a random UUID created on first launch and kept in AsyncStorage, on every build. The bare React Native build used `react-native-device-info`'s `getUniqueId()` (on iOS the IDFV stored in the Keychain, which survives a reinstall; on Android `ANDROID_ID`). After updating, each existing install sends a new device id once, then keeps it; a reinstall gets a new one. The visitor id, anonymous id, user id and attribution are unchanged. Installs that already used the stored fallback id (no `react-native-device-info`) keep it.
- `$att_status` reports the status the device reports (0-3) in `status` and `att_status`, with `status_name` `notDetermined` / `restricted` / `denied` / `authorized` and `authorized: status === 3`. Before, any non-authorized answer was sent as 2 (denied). This is iOS only; on Android `$att_status` still follows the boolean argument (3 or 2). On iOS the argument is used only when the native module is unavailable.
- Renamed internals that described device context or the identify hash as a "fingerprint": `fingerprintOsVersion` / `fingerprintDeviceModel` are now `deviceOsVersion` / `deviceModelName`, and `STORAGE_KEYS.LAST_IDENTITY_FINGERPRINT` is `STORAGE_KEYS.LAST_IDENTITY_HASH`. The stored key string is unchanged, so identify de-duplication carries over.

### Fixed
- Docs: the iOS install lookup window is up to 7 days after install, not 24 hours.
- `PrivacyInfo.xcprivacy`: a comment said the ingest and API domains were listed as tracking domains. They are not, and the comment now says so; the manifest content is unchanged.

## [1.7.22] - 2026-10-11

### Added
- Snapchat click ids are kept. `ScCid` (the param Snap appends, lower-cased to `sccid` by the parser) and `sclid` are stored as `sclid`, persisted, and sent on every event. Before, `sccid` was missing from the capture list, so it only triggered `$deep_link` and was then dropped.
- AppLovin `aleid` (click id) and `alart` (app-user id) are captured from deep links, stored verbatim and persisted. `aleid` is sent on every event like the other click ids. `alart` is a persistent per-user id, so it is sent only on `app_install` and `$deep_link` (and on `$web_attribution_matched` when the lookup response itself carries one), never on general events. It is also sent only when tracking is authorized: the cached advertiser info's `att_status` must be 3 (iOS: ATT authorized; Android: advertising id available and Limit Ad Tracking off). Otherwise, or when the native module is missing (Expo Go), it stays on the device and is removed from every outgoing event, whatever its source.
- iOS privacy manifest: declares `NSPrivacyCollectedDataTypeUserID` (Linked, Tracking; Analytics + Third-Party Advertising), covering `alart` and the user id passed to `identify()`.
- The web-attribution match response (deferred IP lookup and `identify()` email lookup) now gap-fills `twclid`, `li_fat_id`, `sclid` and `aleid` into the persisted attribution and sends them on `$web_attribution_matched` (only when present; a `null` from the API adds no key). The API already returned the first three; they were dropped.
- The first/last touch carries a `clickIdType` for every click id, not only `fbclid` / `gclid` / `ttclid`. Those three keep their precedence; the rest follow the web SDK's order (`gbraid`, `wbraid`, `oppref`, `msclkid`, `twclid`, `li_fat_id`, `sclid`, `dclid`), then `aleid`. Touches also store `gbraid`, `wbraid`, `twclid`, `li_fat_id`, `sclid`, `aleid`.
- `twclid`, `li_fat_id`, `sclid`, `aleid` and `alart` deep links now fire `$deep_link`.
- A link with only a click id (any of the above, no `utm_source` / `lyr`) now records the first/last touch at startup. The gate checked only `utm_source`, `fbclid`, `gclid` and `lyr`, so e.g. a bare `?ttclid=` or `?li_fat_id=` link recorded no touch. `alart` alone still records none.

### Fixed
- The first/last touch is recorded at startup only when the attribution is newer than the last recorded touch (port of the iOS SDK fix). It used to be recorded on every cold start, appending a duplicate touchpoint and rolling the 90-day last-touch expiry forward each launch; with every click id now counting, any stored click id would have done this. Deep-link capture and the web→app merge stamp `attribution_captured_at` (SDK bookkeeping, never sent). Attribution persisted before this release has no stamp and records no new touch until the next deep link or web match.
- Attribution persisted by older releases (only `li_click_id`) now fills `li_fat_id` on load, so LinkedIn clicks from those installs reach ingest under the key it reads. `li_click_id` is still read and still stored.

### Notes
- Raw `sccid` / `ScCid` / `li_click_id` keys (from older SDK builds or `$deep_link` params) are normalised to `sclid` / `li_fat_id` server-side by ingest. No SDK change is needed for them.

## [1.7.21] - 2026-09-03

### Fixed
- App Store upload rejected 1.7.20 with ITMS-91064: `NSPrivacyTracking` true requires a non-empty `NSPrivacyTrackingDomains`. The manifest now lists `tracking.datalyr.com` only, and the SDK sends only IDFA-bearing events (ATT already authorized) to that host; every other event still goes to `ingest.datalyr.com`, which iOS never blocks. Same backend handler.

## [1.7.20] - 2026-09-03

### Added
- `$deep_link` event (parity with the iOS SDK): tracked with the URL's attribution params whenever a deep link carries `lyr`, click ids or UTMs, so post-install re-engagement clicks have an event of their own.
- AdAttributionKit is now actually called: on iOS 17.4+ `updatePostbackConversionValue` / `updatePostbackWithWindow` send the value to both SKAdNetwork and `AdAttributionKit.Postback` (the response carries `adAttributionKitAccepted`). On iOS 18+ `updateReengagementConversionValue` sends a real re-engagement `PostbackUpdate`; on 17.4-17.x it rejects with `unsupported` instead of silently re-sending the install value. Config plugin options `attributionCopyEndpoint` (AttributionCopyEndpoint) and `reengagementPostbackCopies` (EligibleForAdAttributionKitReengagementPostbackCopies).
- Expo config plugin (`app.plugin.js`): `["@datalyr/react-native", { networks: ['meta','tiktok','google','snapchat','apple'], skAdNetworkIds, trackingUsageDescription }]` merges `SKAdNetworkItems` into `Info.plist` (deduped, existing entries kept) and sets `NSUserTrackingUsageDescription` when unset. Apple Search Ads needs no SKAdNetwork id. Android is a no-op. `@expo/config-plugins` is an optional peer.

### Fixed
- HTTP 401 from ingest no longer burns the retry budget and dead-letters cold-start events: the queue is held for a 10-minute grace window with one unconditional warning, then the permanent-4xx path applies.
- `$att_status` event also carries `att_status` (the key the Meta/Snapchat postback mappers read), alongside `status`/`status_name`.
- Android `getAdvertiserInfo` reported `att_status: 3` / tracking enabled when the advertising id was unavailable (no Play Services); now `0` / false.
- Deferred-lookup self-match guard compared the server's `visitor_id` against the internal `visitorId` (never sent); now `anonymousId`.
- Apple Search Ads keys aligned with the iOS SDK (`asa_adgroup_id`, `asa_adgroup_name`, plus `asa_attribution: true`).
- Docs: Expo Go runs events only; SKAdNetwork / IDFA / Apple Search Ads / Play Install Referrer need a development build. Bare React Native must run `npx install-expo-modules@latest` (the package is built on Expo Modules). `expo-application` / `expo-device` / `expo-network` are listed as required for the `/expo` entry point. Dropped the instruction to add `installreferrer` to the app's `build.gradle` (the library declares it). iOS 17.4+ wording is now "SKAdNetwork 4 postback APIs (AdAttributionKit-compatible)".
- HTTP 413 (payload too large) is no longer retried: the event is dead-lettered immediately with an unconditional log naming the event and its byte size, marked `permanent: true`, and skipped by dead-letter replay. `track()` drops `eventData` over 200 000 bytes before enqueue with an `errorLog`.
- `trackWithSKAdNetwork()` without `skadTemplate` now warns once per process unconditionally (was debug-only), so disabled conversion values are visible.
- `bindProviderIdentity()` warns once per unknown namespace (anything outside the server's `KNOWN_EXTERNAL_NAMESPACES`) that no webhook will join it; the event is still sent.
- iOS: `initialize()` warns once, unconditionally, when the native modules are not linked (Expo Go, or a build without `pod install`) so SKAdNetwork / IDFA / Apple Search Ads being disabled is no longer silent.
- `getSuperwallAttributes()` / `getRevenueCatAttributes()` set `datalyr_id` to the internal `visitorId`, which is never sent to the server (the wire carries `anonymousId`, stored as `visitor_id`). The webhook visitor-id leg could therefore never match. Now sends `anonymousId`.
- `alias()` defaulted `previousId` to `visitorId` (never on the wire); now `currentUserId` or `anonymousId`, so prior anonymous events actually link (port of the iOS SDK fix).
- SKAdNetwork registration on iOS 17.4+ sent a `0/low` postback value on every cold launch, resetting any in-window high-water value. Registration is now once per install (persisted flag; port of the iOS SDK fix).
- `PrivacyInfo.xcprivacy` no longer lists `ingest.datalyr.com` / `api.datalyr.com` under `NSPrivacyTrackingDomains`: iOS fails requests to listed domains until ATT is granted, which would block event ingest for un-prompted and denied users.
- `errorLog` (dropped events, dead-letter moves, bad keys) is now visible in release builds, not only under `__DEV__`. The Expo build (`utils-expo.ts`) had its own `__DEV__`-gated copy; it now matches.
- Event queue load now merges with events enqueued while the async load was in flight instead of replacing them.
- Apple Search Ads attribution request has a 5s timeout instead of URLSession's 60s default, so SDK init is not gated on Apple.
- Android: Play Install Referrer settles its promise on service disconnect (init could hang forever); GAID fetch catches `Throwable` (a missing ads-identifier class would have crashed the process) and filters the Android 13 zero id.
- Android in Expo apps: `expo-module.config.json` listed the React Native `DatalyrPackage` under `android.modules`, which Expo emits into its Kotlin `Module` list (a compile error) while its react-native-config resolver suppressed normal RN autolinking for the package. The config is now Apple-only, so RN autolinking registers `DatalyrPackage` (GAID, Play Install Referrer) on Android.
- Podspec now ships `PrivacyInfo.xcprivacy` as a resource bundle and declares the AdSupport / AppTrackingTransparency / StoreKit frameworks (AdServices weak-linked).
- `ConversionValueEncoder.encodeWithSKAN4`: a revenue-bearing template event (`subscribe`, `purchase`, `upgrade`) tracked without a numeric `revenue`/`value` was demoted to coarse `low`; the template's coarse value now stands unless a real amount is present.
- Expo SDK 54 autolinking (expo-modules-autolinking 3.x) never registered `DatalyrNativeModule` / `DatalyrSKAdNetworkModule`: the resolver only scans top-level subdirectories for podspecs, and ours lives at the package root. `expo-module.config.json` now uses the `apple` platform key and declares `podspecPath`, so the Expo modules provider imports the pod again (restores SKAdNetwork/AdAttributionKit registration, native IDFA and Apple Search Ads attribution in Expo apps).

## [1.7.19] - 2026-08-25

### Fixed
- **The Play install referrer delivered names and Google ids, and dropped everything
  else.** `parseReferrerUrl` kept every referrer param on `referrerData`, but
  `getAttributionData()` — the fixed-shape object spread into event payloads — forwarded
  only `utm_*` and `gclid`/`gbraid`/`wbraid`. DATALYR links have packed `dl_click_id` /
  `dl_click_id_type` into the referrer all along, so the ONE deterministic Android bridge
  was silently discarding the Meta/TikTok/Snap click id at this boundary; those installs
  fell back to the probabilistic IP match for a value they already carried. Forwarded now
  as `clickId`/`clickIdType` (the wire shape ingest maps back onto `fbclid`/`ttclid`/...),
  plus the new ad entity ids below. Keys are added only when present: this object is
  spread after persisted attribution, and an explicit `undefined` would erase a value the
  deep link or web bridge already recovered.
- **The deferred web→app lookup stopped asking two hours before the server stopped
  answering.** The SDK asked for 60 minutes after the install and the server answers for
  180. The SDK now asks for 180 minutes too, like the iOS SDK.

### Fixed
- **The Android fingerprint reported an API level where a marketing version was
  expected.** Both device-info fallback paths (`utils.ts`, no react-native-device-info
  or a getter throw) send `Platform.Version`, which on Android is the SDK API level
  (34), while the server compares it against the version parsed from the CLICK's user
  agent (14). Neither the exact nor the major-version comparison could ever match, so
  the strongest single corroborating signal was dead on those paths; the same fallbacks
  emit `'Android'`/`'Unknown'` as the model, which likewise never matches real hardware.
  `fingerprintOsVersion()` now maps API level → release (omitting unmappable levels
  rather than sending a wrong one) and `fingerprintDeviceModel()` drops the placeholders.

### Added
- **An install can be matched to a store click up to 7 days old.** The deferred lookup now
  sends the device's OS version, model, language and time zone. The SDK's own window widens
  from 180 minutes to 7 days, so a device that is offline at install can still recover its
  attribution days later. A `no_candidates` answer inside the first hour after install stays
  eligible for one more launch. A miss reports its reason, such as `below_threshold` or
  `ambiguous`. Older SDK versions are matched as before.
- **`getSuperwallAttributes()` / `getRevenueCatAttributes()` carry the ad entity ids**
  (both the bare and Expo builds). Both helpers re-list fields by hand and neither was
  updated when the ids landed: they emitted `campaign`/`$campaign` (the campaign NAME)
  with no id equivalent, so a Superwall audience filter or a RevenueCat-sourced
  conversion could only ever be keyed by a name that breaks on rename. A new
  `attribution-passthrough-contract` test suite pins the contract for both builds, so
  adding a field to `AttributionData` without threading it through now fails a test.
- **Ad entity IDs cross the web→app bridge.** `campaign_id`, `adset_id`, `ad_id`,
  `placement` and `site_source_name` are merged from the lookup response into persisted
  attribution, so they ride every later event and reach the Superwall / RevenueCat
  attribute helpers. Ad identity previously reached revenue only as NAMES via the UTMs,
  and a name join back to synced spend breaks retroactively for a whole reporting period
  the moment a buyer renames a campaign mid-flight. The Android install referrer carries
  the same IDs, so a Play-referrer install gets them deterministically with no match.
  `placement` and `site_source_name` are new `AttributionData` fields; `placement` is
  Meta's placement NAME, distinct from the existing numeric `placement_id`.
- **`$attribution_match` reports every match attempt, matched or not,** in both the bare
  and Expo builds. A miss used to be a debug log and nothing else, so the only installs
  producing an event were the ones that matched, which makes the match rate uncomputable
  from event data. Carries `matched`, `reason` (`matched` / `no_candidates` /
  `no_web_traffic` / `request_failed` / `identity_only` / `self_match` / `not_enabled`),
  `match_candidates`, `match_score` and `match_window_minutes`. Deliberately separate from
  `$web_attribution_matched`, which stays the bridge event downstream readers consume and
  still fires only on a real match.

## [1.7.18] - 2026-08-02

(entry added later)

### Fixed
- The deferred web attribution lookup is retried on a later launch until the server gives a definitive answer. Before, a failed first-launch lookup (for example an offline cold start) was never retried. Retries stop at the end of the server's 60-minute match window or after a capped number of attempts. Devices that already had the SDK are marked resolved on upgrade. `reset()` keeps this state.

## [1.7.17] - 2026-08-02

(entry added later)

### Added
- `bindProviderIdentity(namespace, providerUserId)` (instance and static, bare and Expo). Sends `$provider_identity_bound` with `external_ids`, so provider webhooks (RevenueCat, Superwall) can be joined to the install without the `datalyr_id` attribute.

### Fixed
- The RevenueCat attribute key is `datalyr_id`. It was `$datalyrId`, which RevenueCat strips because it reserves the `$` namespace.

## [1.7.16] - 2026-07-25

### Fixed
- **Expo: `identify()` deduplication was dead code.** `STORAGE_KEYS.LAST_IDENTITY_FINGERPRINT`
  existed in `utils.ts` but was missing from `utils-expo.ts`, so the Expo build read and wrote
  an `undefined` storage key. AsyncStorage only warns on a non-string key, so the 1.7.15
  suppression silently no-opped on every Expo app and `reset()`'s clear did nothing. Expo now
  suppresses redundant identifies exactly as the bare build does.
- **The whole Expo half of the package is now type-checked and compiled.** `tsconfig.json`
  excluded `utils-expo.ts`, `expo.ts`, `expo-router-tracking.ts`, `datalyr-sdk-expo.ts` and
  `utils-interface.ts`, so `npm run build` never checked or emitted any of them — which is why
  the bug above shipped, and why `lib/expo.js` (the entry declared in `package.json` `exports`)
  did not exist. Ambient declarations for the optional `expo-application` / `expo-device` /
  `expo-network` peers replace the exclusion, so those files compile without forcing the Expo
  SDK into bare-RN installs.
- **A failed web-attribution lookup can retry again.** 1.7.15's redundant-identify early return
  sat before the only call site of `fetchAndMergeWebAttribution`, which marks an email "checked"
  only after an HTTP 200 precisely so a transient failure retries on the next `identify()`. That
  retry became unreachable, so a single 5xx or timeout lost web→app attribution for the lifetime
  of the install. The lookup now runs on every `identify()`; after a 200 its own marker
  short-circuits it before any network I/O, so the request volume 1.7.15 removed stays removed.
- **`DEAD_LETTER_QUEUE` added to the Expo `STORAGE_KEYS`** for parity. No runtime change — the
  shared `event-queue.ts` imports that key from `./utils` on both builds — but the drift is now
  caught by a test.

### Changed
- **The SDK version is written in exactly one place** (`src/version.ts`). It was six: the
  envelope's `context.version`, the `User-Agent`, `properties.sdk_version` on each build, and an
  `app_install`-only stamp on each. `tests/version-parity.test.ts` fails the build if any file in
  `src/` or `tests/` hardcodes it again, or if it drifts from `package.json`.
- `package-lock.json` resynced — it had been stranded at 1.7.13 through two releases.

## [1.7.15] - 2026-07-25

### Fixed
- **`identify()` no longer re-emits unchanged identity.** Apps commonly call `identify()` on
  every launch or screen; each call emitted a `$identify` event and triggered a web-attribution
  lookup even when nothing had changed. A fingerprint of
  `visitorId | userId | sorted traits` is persisted, and an exact repeat now skips both. The
  visitor id is part of the fingerprint, so a `reset()` or reinstall always re-emits and identity
  links are never lost. (Dead on Expo until 1.7.16 — see above.)

## [1.7.14] - 2026-07-25

### Fixed
- **Identity-only and self-referential web→app matches are no longer recorded as touches.** The
  attribution lookup could return an identity match with no actual click, and the SDK recorded it
  as a web match anyway — including cases where the returned `visitor_id` was the device's own.
  Both the email and deferred/IP lookup paths now return early on `identity_only === true` and on
  a self-referential `visitor_id`.

## [1.7.13] - 2026-07-12

### Added
- **`schema_version` envelope stamp.** Every event now carries `schema_version: 1`,
  the first canonical envelope version shared across the SDK fleet, on both the bare and Expo
  entry points, so the ingest contract layer can key on one version marker.
- **Caller-supplied `event_id` for idempotent delivery.** A non-empty string
  `properties.event_id` becomes the wire `eventId` (and is stripped from properties), mirroring
  the iOS/Node SDKs — a deterministic dedup key for a client that double-tracks a purchase
  alongside a Stripe/RevenueCat webhook. Omitted/empty → a fresh UUID. Both bare + Expo.

### Fixed
- **Event-name validation no longer silently drops previously-valid names.**
  The earlier tightening (`/^[A-Za-z0-9_.$-]+$/`) plus a whitespace-only `normalizeEventName` meant an
  existing app calling `track('checkout:step_1')` — or any non-ASCII name like `購入完了` — had the
  event DROPPED on upgrade (and the reject log was `__DEV__`-only, so prod was silent). The charset
  now matches iOS's Unicode alphanumerics (`/^[\p{L}\p{N}_.$-]+$/u`), and `normalizeEventName` maps
  ANY run of out-of-charset chars → a single `_` (with an always-on warn) — so `checkout:step_1` →
  `checkout_step_1` is recorded and a Unicode name passes through unchanged. Both bare + Expo.
- **The identify-time `/attribution/lookup` request now has a 10s timeout.** Its
  sibling deferred-lookup already bounded its `fetch` with a 10s `AbortController`, but the
  email lookup (`fetchAndMergeWebAttribution`, which runs on `identify(email)` — every session)
  had none, so a stalled connection hung the promise indefinitely, leaking the socket/timer. It
  now aborts at 10s (both bare + Expo); on abort/timeout `checked` stays unset so the next
  `identify(email)` retries. (Verified `checkAppVersion` is a no-op parity concern — it's an
  exported consumer helper that the SDK never auto-invokes, and both builds already ship the same
  manual `trackAppUpdate`.)
- **The Expo and bare entry points silently diverged.** (a) Event-name validation:
  bare accepted any non-empty string while Expo rejected anything with a space, so
  `track('Order Completed')` recorded on bare and was silently DROPPED on Expo. Both now
  normalize spaces→underscores (with a warn) and validate against one fleet charset
  (`[A-Za-z0-9_.$-]`, ≤100). (b) SKAN routing: Expo's `trackAddToCart`/`trackInitiateCheckout`/
  `trackCompleteRegistration`/`trackLead` called plain `track()` — mid-funnel conversion values
  never updated on Expo — and now route through `trackWithSKAdNetwork` like bare. (d) Session-id
  format: Expo used a bare UUID; it now uses the bare `sess_<ts>_<rand>` format so
  `context.session_id` is identical across variants. (c) E-commerce property-name parity: the
  two builds shaped the SAME conversion event with DIFFERENT keys — bare emitted
  `product_id`/`product_ids`/`product_name`/`query`/`result_ids`/`method`, Expo emitted the
  Meta-canonical `content_id`/`content_ids`/`content_name`/`search_string`/`registration_method`
  — so a dashboard or conversion-rule keyed on one spelling saw only half the fleet's traffic.
  The per-event property shaping is now a single pure module (`src/ecommerce-properties.ts`)
  imported by **both** entry points, and each builder emits BOTH the canonical Meta key AND the
  legacy alias (emit-both, like the web SDK's `utm_*`), so every existing dashboard/rule
  keeps working. `viewContent` also now defaults `content_type` to `"product"` on Expo (bare
  already did). +7 tests, 57/57.
- **LinkedIn clicks were never captured; Impact clicks used a non-canonical name.** The
  capture whitelist had `li_click_id` (a param LinkedIn never sends) instead of `li_fat_id`
  (LinkedIn's real param), and `irclickid` had no mapping. Now captures `li_fat_id`/`irclid`
  (canonical wire names), maps legacy `li_click_id`→`li_fat_id` and `irclickid`→`irclid`, and
  stores both old+new for one release. `li_fat_id` is also whitelisted for deep-link capture.
- **`identify()` traits are normalized for server-side matching.** `firstName`/`lastName`/
  `phoneNumber` now map to `first_name`/`last_name`/`phone`, and `email`/`phone` are hoisted to
  the `$identify` event root (mirrors the iOS key set) so advanced matching finds them. Both variants.
- **SKAdNetwork/AdAttributionKit registration now runs at init** (`registerForAttribution()`,
  iOS-only, swallow-and-log) so the first conversion-value update isn't dropped for not being
  registered. Both variants.
- **Data loss: `app_install` could be permanently lost.** The first-launch marker
  (`@datalyr/first_launch_time`) was persisted during attribution init — *before* `app_install`
  was tracked — so a crash/kill in between made the next launch look like a returning user and
  `app_install` was never sent. The marker is now committed by `markInstallTracked()` only AFTER
  `app_install` is enqueued (in-memory `install_time`/`isInstall()` are unaffected), so an
  interrupted first launch re-fires `app_install`. Both bare + Expo.
- **Identity bleed: `reset()` cleared attribution AFTER rotating ids, and left the
  journey.** A `track()` interleaving reset could emit the NEW visitor id with the OLD click-ids
  (crediting the new user to the old user's ad click), and the per-identity journey carried A→B.
  `reset()` now wipes attribution + `journeyManager.clearJourney()` BEFORE rotating anon/visitor/
  session ids (auto-events re-reads the id via its `getSessionId` callback). Both bare + Expo.
- **Session corruption: the session id could rotate mid-session with no `session_start`.**
  `LAST_SESSION_TIME` was refreshed only by `getOrCreateSessionId` (init / foreground / reset) —
  never by `track()` — so after >30 min of continuous foreground use the next background→foreground
  wrongly rotated `session_id` while auto-events resumed the old session: events carried a session
  id that never got a `session_start`, and `session_end` fired with the old id, corrupting every
  session join >30 min. `track()` now refreshes `LAST_SESSION_TIME` via a throttled `touchSession()`
  (one write per 60s) in both the bare and Expo variants.
- **Session race: `session_start` could carry the stale session id on foreground.** The
  AppState `active` handler ran `refreshSession()` and `handleAppForeground()` concurrently and
  unawaited, so on a genuine expiry `session_start` could emit with the OLD id while later events
  carried the NEW one. It now `await`s `refreshSession()` before notifying auto-events (both variants).

### Changed
- **`ios/PrivacyInfo.xcprivacy` now accurately declares tracking.** It said
  `NSPrivacyTracking=false` with empty domains and every data type `Linked/Tracking=false`,
  while the SDK reads the IDFA when ATT-authorized, attaches it to events, and forwards
  click-ids / hashed email+phone / purchases to third-party ad CAPI. Now declares
  `NSPrivacyTracking=true`, the `ingest.datalyr.com`/`api.datalyr.com` tracking domains, and
  DeviceID / EmailAddress / PhoneNumber / PurchaseHistory / CoarseLocation / ProductInteraction
  as Linked+Tracking (Analytics + ThirdPartyAdvertising). **App Store implication:** embedding
  apps must reflect this in their App Privacy label; it reflects behavior already occurring.

## [1.7.12] - 2026-06-10

JS-only, applied to BOTH the
React Native and Expo entry points. No native changes.

### Fixed
- **Deep-link & Play Install Referrer parsing on bare React Native.** Hermes
  ships throwing stubs for `URL.searchParams` / `URLSearchParams`, so deep-link and
  Play-referrer attribution params (lyr, fbclid, gclid, ttclid, utm_*, gbraid, wbraid) were
  silently dropped on bare RN. Replaced with a dependency-free query-string parser
  (`parseQueryString`) that decodes per component; the Play referrer is now parsed raw
  (no whole-string pre-decode that corrupted encoded `&`/`=` and threw on a stray `%`).
- **`destroy()` no longer permanently bricks the SDK.** `initializing` is now cleared
  in a `finally` and reset in `destroy()`, which also tears down the attribution + auto-events
  managers. A `destroy()` → `initialize()` cycle re-initializes and delivers events again.
- **`$alias` writes the correct identity link.** `createEventPayload` no
  longer clobbers the `$alias` event's `userId` with a stale identified user, and a pre-init
  `alias()` now backfills a truthy `previousId` at payload time — so the
  link is written for the intended user.
- **Dead-letter replay.** Events that exhaust retries or evict on overflow
  are now replayed on init and on offline→online reconnect (bounded by a replay counter +
  age cap), instead of being write-only-lost. Connectivity-class failures no longer burn the
  retry budget. HTTP 429/408 are treated as retryable backpressure and honor `Retry-After`.
- **Network online-ness change detection.** The network manager now notifies on a
  change in the *derived* online value (`isConnected && isInternetReachable !== false`), so
  reachability-only transitions (captive portals, WiFi-without-internet) no longer leave the
  queue stuck offline or stuck online.
- **Web attribution merge completeness.** `mergeWebAttribution` now gap-fills
  gbraid/wbraid/fbp/_fbp/fbc/_fbc/lyr (previously dropped) and awaits the save.
- **Session correctness.** `session_start`/`session_end` now use the
  canonical wire `session_id`; `session_start` fires only on a genuinely new session;
  `session_end` duration is measured to last activity (excludes the background gap) and the
  `events` count is wired. Expo session timeout is now an idle/sliding window like RN.
- **`reset()` rotates the anonymous id and forces a new session.** Prevents logout→
  login on one device merging two users in the identity graph.
- **Journey records click-id-only deep links.** First/last-touch now record for the
  default Meta-ad shape (`?fbclid=...` with no UTMs).
- **Degraded device-info fallback.** Uses the real runtime locale instead of a
  hardcoded `en-US` (which fabricated `country=US` for every event), and persists a stable
  fallback device id.
- **Caller event fields win over persisted attribution.** `createEventPayload` spreads
  attribution first and caller `eventData` last; the email web-attribution path now merges
  before tracking (matching the IP path).
- **Identity / lookup robustness.** A mid-init `identify()` is
  no longer overwritten by the persisted user; the web-attribution lookup is marked checked
  only after the body parses; the queue drain measures progress by removals (so a concurrent
  enqueue can't strand a just-queued terminal event); and corrupted persisted queue entries
  are filtered on load instead of jamming the queue head.

## [1.7.11] - 2026-06-10

(entry added later)

### Fixed
- `initialize()` is idempotent. A repeat call (hot reload, double call) no longer adds a second AppState listener and network subscription or sends a duplicate `session_start`.
- A deep link is handled once. Before, each `AttributionManager.initialize()` added another `Linking` listener.
- When the event queue is full, the oldest event goes to the dead-letter store with an error log instead of being dropped silently.

## [1.7.10] - 2026-06-10

(entry added later)

### Fixed
- Events queued before a cold start are no longer sent with an empty API key (401, then dead-lettered). `initialize()` now stops the placeholder queue built in the constructor before it creates the configured one.

## [1.7.9] - 2026-06-03

Includes the changes that were committed under 1.7.8 but not published: the singleton
export, the Play Install Referrer merge, the sliding-window rate limiter, the Expo network
wiring and the locale region.
**Before you update:** the SKAdNetwork values changed. Update the schema in your ad
network's settings.

### Fixed
- **`session_id` now travels in `context`** (was in `properties`), where the server reads it. Before, the server did not use the SDK's session.
- **`alias()` now writes identity links.** It sent an event name and a key that the server does not read, so an alias linked nothing. Now sends `$alias` and `userId`.
- **Web→app bridge now emits `_fbp`/`_fbc`** (the Meta cookie names) alongside bare `fbp`/`fbc`, so the values recovered from the web reach Meta.
- **Stale version markers corrected**: `context.version` `1.7.5` → `1.7.8`, `User-Agent` `@datalyr/react-native/1.5.0` → `1.7.8`.
- **Event queue drains fully**: `flush()`/processing now loops until the queue is empty (was a single `batchSize` batch), so a backlog or the terminal `session_end` on background isn't left behind; persists per batch.
- **Dead-letter instead of silent drop**: events that exhaust retries move to a capped (`@datalyr/dead_letter_queue`, 100) store with an error log, instead of vanishing.
- **`trackPurchase`/`trackSubscription` now send `value` (and `revenue`)** so a conversion rule whose `value_path` is `value` doesn't forward a $0 conversion to ad platforms.
- **Expo parity**: the Expo SDK now fires `$att_status` (with the `initialized` guard) and `$network_status_change` — both were RN-only and silently omitted on Expo.

- **SKAdNetwork conversion-value schema rebuilt (was silently dropping purchases).** `ConversionValueEncoder.ts` assigned bits 6 & 7, which overflow the 6-bit (0–63) fine value and clamp to 63 — so `signup`/`view_item` reported a *higher* value than `purchase` (max 15). Since SKAN only revises the value upward, a signup-then-purchase user locked at 63 and the purchase + revenue were never recorded. Rewritten to the mixed model `fineValue = (funnelRank << 3) | revenueTier` (down-funnel = higher), so values fit 0–63 and `purchase` always outranks `signup`. Update the schema in your ad network's settings to the new mapping. (Mirrors the iOS SDK.)

## [1.7.8] - 2026-05-31

### Changed
- **Web→app email attribution now emits the canonical `$web_attribution_matched` event** (with `match_method: 'email'`) instead of the separate `$web_attribution_merged`. The email/`identify()` match path and the IP/deferred match path now fire the same event name, distinguished by `match_method` (`'email'` vs `'ip'`). This lets the server-side attribution bridges (Meta CAPI recovery, trackable-link `lyr`) recover web attribution for webhook conversions from email matches — previously only IP matches bridged, because no server reader consumed `$web_attribution_merged`. No API or integration changes required.

## [1.6.0] - 2026-03

### Removed
- **Meta (Facebook) SDK** - Removed FBSDKCoreKit (iOS) and facebook-android-sdk (Android) dependencies
- **TikTok Business SDK** - Removed TikTokBusinessSDK (iOS) and tiktok-business-android-sdk (Android) dependencies
- Removed ByteDance maven repository from Android build
- Removed `MetaConfig`, `TikTokConfig` TypeScript interfaces
- Removed `MetaNativeBridge`, `TikTokNativeBridge` native bridge modules
- Removed all client-side event forwarding to Meta/TikTok
- Removed `meta-integration.ts`, `tiktok-integration.ts`, `DatalyrObjCExceptionCatcher`

### Changed
- Conversion event routing to Meta (CAPI), TikTok (Events API), and Google Ads is now handled entirely server-side via the Datalyr postback system
- IDFA/ATT and GAID now use native Apple/Google frameworks directly
- `getPlatformIntegrationStatus()` returns only `appleSearchAds` and `playInstallReferrer`

### Migration from v1.5.x
Remove `meta` and `tiktok` config objects from your `initialize()` call:
```typescript
// Before (v1.5.x)
await Datalyr.initialize({
  apiKey: 'dk_...',
  meta: { appId: 'FB_APP_ID', clientToken: '...' },     // REMOVE
  tiktok: { appId: '...', tiktokAppId: '...' },          // REMOVE
});

// After (v1.6.0)
await Datalyr.initialize({
  apiKey: 'dk_...',
});
```
No other code changes needed. All tracking methods (`trackPurchase`, `trackAddToCart`, etc.) work the same — events are routed to ad platforms server-side via your Datalyr postback rules.

If you were importing `metaIntegration` or `tiktokIntegration` directly, remove those imports — they no longer exist.

iOS: Remove from Info.plist: `FacebookAppID`, `FacebookClientToken`, `FacebookDisplayName`, and `LSApplicationQueriesSchemes` entries for TikTok.

Android: No changes needed — Meta/TikTok dependencies are automatically removed on `pod install` / gradle sync.

## [1.3.1] - 2026-01

### Added
- **iOS 18.4+ Features** - Geo-level postbacks, development postbacks, overlapping windows
- **Privacy Manifest** (`ios/PrivacyInfo.xcprivacy`) - Required for App Store compliance
- **Network Status Detection** - Automatic online/offline handling with queue sync
- `SKAdNetworkBridge` iOS 18.4+ methods:
  - `isGeoPostbackAvailable()` - Check for geo-level postback support
  - `setPostbackEnvironment()` - Configure sandbox/production mode
  - `getEnhancedAttributionInfo()` - Full feature matrix by iOS version
  - `updatePostbackWithWindow()` - Overlapping window support
  - `enableDevelopmentMode()` / `disableDevelopmentMode()` - Convenience methods
- Migration guides from AppsFlyer and Adjust
- Comprehensive troubleshooting section in README

### Changed
- Parallel SDK initialization for faster startup
- Enhanced TypeScript types for iOS 18.4+ responses

## [1.2.1] - 2025-01

### Added
- Apple Search Ads attribution support via AdServices framework (iOS 14.3+)
- `getAppleSearchAdsAttribution()` method to retrieve attribution data
- Automatic capture of Apple Search Ads attribution on SDK initialization
- Apple Search Ads data included in all events (asa_campaign_id, asa_keyword, etc.)

## [1.2.0] - 2025-01

### Added
- Bundled Meta (Facebook) SDK for iOS via native module
- Bundled TikTok Business SDK for iOS via native module
- Deferred deep link support for Meta attribution
- Advanced Matching support for Meta and TikTok
- Platform integration status methods
- `updateTrackingAuthorization()` for ATT handling

### Changed
- Native SDKs are now bundled via CocoaPods (no additional npm packages required)
- E-commerce events auto-forward to Meta and TikTok when available

## [1.1.0] - 2025-01

### Fixed
- Race condition during initialization where install event was tracked before SDK was ready
- Screen view events now use `pageview` (singular) to match web script
- Authentication issues with the server

### Changed
- SDK now uses server-side API endpoint by default
- API key is now required for authentication

## [1.0.0] - 2024

### Added
- Core event tracking with `track()`, `screen()`, `identify()`
- Automatic event tracking (sessions, screen views, app lifecycle)
- SKAdNetwork conversion value encoding with industry templates
- Mobile attribution tracking (UTM, click IDs)
- Event queue with offline support and batching
- React Native and Expo support
- TypeScript support
