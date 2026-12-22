# MyScoutee for Huawei AppGallery

This build targets Android-compatible Huawei devices with HMS Core. It shares
the Android WebView, selected web frontend, Firebase Auth, camera, audio,
location and file handling with the Google Play build. Google Play uses FCM
for notifications. This build uses Huawei Push Kit. It does not target native
HarmonyOS NEXT.

The two builds share the configured Android application ID. Only one
can be installed in an Android profile at a time. An in-place update requires
a compatible signing certificate and version code. Use two phones to test the
same account on both stores.

## Build before verification

Follow the [Android prerequisites](../android/README.md), including the production
web build. Keep the existing private `android/app/google-services.json` in place
for Firebase Auth. Run these commands from the application’s mobile directory.

```sh
npm run android -- -Pmobile.store=huawei :app:assembleLocalDebug
adb install -r huawei/build/outputs/apk/local/debug/app-local-debug.apk
```

The `local`, `dev` and `prod` profiles use the existing Android origins.
For a local API, forward the port from `android/.env.local` with `adb reverse`
as in the [Android instructions](../android/README.md). A debug build without
Huawei configuration can open the app but cannot request a Push Kit token.
A release build requires the configuration and Android signing credentials.

## Enable Push Kit after verification

1. In [AppGallery Connect](https://developer.huawei.com/consumer/en/doc/HMSCore-Guides-V5/android-config-agc-0000001050170137-V5/),
   register the Android app with the package above. Enable Push Kit and add
   the SHA-256 certificate fingerprint for each signing key used on a device.
   Use `apksigner verify --print-certs` on a signed APK to check the fingerprint.
2. Download `agconnect-services.json` for this app to `huawei/agconnect-services.json`.
   Keep the file private. The build reads the app, CP and product IDs and
   checks the package. It does not package the JSON or the OAuth client secret.
3. Set `HUAWEI_PUSH_CLIENT_ID` and `HUAWEI_PUSH_CLIENT_SECRET` from the project's
   OAuth credentials on the server. Production Compose reads `server/.env.secrets`
   (installed as `/etc/myscoutee/myscoutee.secrets.env`). For development, pass
   both variables to Compose through its environment. Recreate the
   `profilemanagement` container using the deployment's normal Compose options
   so it reads the new values. For split deployments supply the variables to
   the `communication` service. Keep the Firebase settings as they are.
4. Build and install the configured app. For a signed APK run
   `npm run android -- -Pmobile.store=huawei :app:assembleProdRelease`. The output is under
   `huawei/build/outputs/apk/prod/release/`. For a test phone rebuild the
   debug APK with the registered debug fingerprint.

The phone obtains its own [Push Kit token](https://developer.huawei.com/consumer/en/doc/HMSCore-Guides/android-client-dev-0000001050042041/).
The server obtains and renews its [OAuth access token](https://developer.huawei.com/consumer/en/doc/HMSCore-References/https-send-api-0000001050986197/).
Neither token needs manual entry. A missing credential leaves Huawei delivery
inactive. Demo sessions do not send real Huawei notifications.

## Verify both stores

Allow notifications on both phones and sign into the same account. Use a
real session with an eligible device notification and keep both apps in the
background. Expect one notification on each phone. Turn off notifications on
one phone, repeat with a new event and confirm only the other phone receives
it. Firebase topic sends remain Firebase-only. An AOSP emulator without HMS
Core can check startup but cannot confirm Push Kit delivery.
