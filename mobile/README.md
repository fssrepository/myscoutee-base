# Native frontend package

Web and native packaging consume a common frontend version. Install the selected packages in the application's `frontend/mobile` directory.

| Matrix target | Source | npm package |
| --- | --- | --- |
| `android` | `mobile/android` | `@fssrepository/myscoutee-base-mobile` |
| `huawei` | `mobile/huawei` | `@fssrepository/myscoutee-base-huawei` with the matching Android package |
| `ios` | `mobile/ios` | `@fssrepository/myscoutee-base-ios` |

The sibling
`angular/prod` holds the default web application. Export `FRONTEND_FRAMEWORK=react`
to use `react/prod` for Android, Huawei, APK verification and iOS. No server checkout is needed.
Each app owns its identity, origins, credentials and native extensions.
Set `portraitOnly=true` in the app’s `mobile/app.properties` to request portrait orientation on Android, Huawei and iOS. Omit it to keep the default orientations.

[Android](android/README.md) is the default mobile target. The optional
[AppGallery](huawei/README.md) and [iOS](ios/README.md) targets remain disabled
until qualified. The native implementation and tests originate in the shared
mobile project at revision `77611bf8`.

Each installed app identifies its distribution channel and positive integer build in its existing WebView user agent. The API can return `X-MyScoutee-Mobile-Build` on an ordinary response such as deployment configuration, login or profile. For example, an APK with `MyScouteeBuild/apk/2` can receive `apk/3`. There is no polling, new endpoint, profile field or push delivery. A resumed WebView learns of changes on its next successful API response.

Increment Android `versionCode` or the iOS `CURRENT_PROJECT_VERSION` for every distributed native build, including native-only fixes. Keep the numbers increasing across marketing versions. The web build ID and marketing version do not trigger notices.

| Distribution | Server setting | Notification opens |
| --- | --- | --- |
| Direct Android APK | `MOBILE_APK_BUILD` | Application frontend release |
| Google Play installation | `MOBILE_PLAY_BUILD` | Google Play listing for this application ID |
| AppGallery build | `MOBILE_HUAWEI_BUILD` | AppGallery listing for this application ID |
| iOS | `MOBILE_IOS_BUILD` | App Store listing for the configured Apple ID |

Once a build is available to everyone on a channel, run the signed partial deployment with `server` selected and `LAB_MOBILE_BUILDS=apk=7` for direct APK build 7. Use `play`, `huawei` or `ios` for store releases. The API reads these per-channel overrides from its read-only update directory. Omitted channels retain their values. Zero disables a channel. The environment settings above supply defaults for installations without overrides. Uploading an APK or rolling out a web release alone leaves these settings unchanged. For iOS, set `IOS_APP_STORE_ID` to the numeric App Store Connect Apple ID when running `npm --prefix mobile run ios -- prod`. The app skips the notice if its listing is missing.

The app posts a quiet local notification once per newer build when system notifications are allowed. The update check does not ask for permission or interrupt the WebView. Tapping the notice opens the distribution page. The response cannot supply notification text or a destination URL. Existing installations without this feature need one manual or store update first.
