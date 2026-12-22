# Android

Build from a frontend checkout with JDK 17 or newer, Android SDK 36,
Build Tools 36.0.0, Node and npm matching `angular/.nvmrc`.
Set `ANDROID_HOME` or `sdk.dir` in the ignored `mobile/android/local.properties`.

```sh
make web  # or export FRONTEND_FRAMEWORK=react first if available
npm --prefix mobile ci
npm --prefix mobile run android -- testProdDebugUnitTest assembleProdDebug
```

The Gradle wrapper, bridge and common resources are installed with the
mobile package. The APK embeds the existing production directory and
checks its version. The build reads the selected origin from
`mobile/android/.env.local`, `.env.dev` or `.env.prod`. Use HTTPS for dev
and prod. A local emulator can use `adb reverse tcp:8080 tcp:8080`
and `assembleLocalDebug`. Override the origin with `-Pmobile.origin=...`.

The Android application ID, next version code and APK update URL belong to
`mobile/android/app.properties`. Keep private inputs under that same Android
directory. Supply the application's own `app/google-services.json` for Firebase.
An unconfigured debug build cannot register for push or authenticate with
native Firebase. A project with `requireFirebase=true` requires it for release.

Release builds are unsigned by default, even with a keystore on disk. Set
`ANDROID_SIGN=true` to sign within the same Gradle build. An unsigned APK is
an intermediate package for subsequent signing. It cannot be installed or
used as an application update. Pass `--unsigned` to `verify:apk` to require
an unsigned output. Debug variants retain Android's debug signing.

For signed `assembleProdRelease` or `bundleProdRelease`, put `storeFile`, `storePassword`,
`keyAlias` and `keyPassword` in the ignored `keystore.properties`.
Resolve `storeFile` from the Android directory, typically `app/release.keystore`.
Outputs go into `mobile/android/app/build/outputs`. Never publish the inputs.
