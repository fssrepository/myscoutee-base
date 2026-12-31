package com.myscoutee.mobile;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import androidx.webkit.WebViewStartUpConfig;
import android.Manifest;
import android.app.NotificationManager;
import android.content.pm.PackageManager;
import android.content.Intent;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.ActivityNotFoundException;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.WebChromeClient;
import android.webkit.ValueCallback;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebView.WebViewTransport;
import android.os.Message;

import com.google.firebase.FirebaseApp;
import com.google.firebase.FirebaseOptions;
import com.google.firebase.auth.AuthCredential;
import com.google.firebase.auth.AuthResult;
import com.google.firebase.auth.FirebaseAuth;
import com.google.firebase.auth.FirebaseAuthException;
import com.google.firebase.auth.FirebaseAuthUserCollisionException;
import com.google.firebase.auth.OAuthCredential;
import com.google.firebase.auth.OAuthProvider;
import com.google.android.gms.tasks.Task;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Locale;
import java.util.concurrent.ForkJoinPool;

public final class MainActivity extends Activity {
    private static final String AUTH_LOG_TAG = "MyScouteeAuth";
    private static final int LOCATION_PERMISSION_REQUEST = 1001;
    private static final int NOTIFICATION_PERMISSION_REQUEST = 1002;
    private static final int FILE_CHOOSER_REQUEST = 1003;
    private static final int MEDIA_PERMISSION_REQUEST = 1004;
    private static volatile boolean appInForeground;
    private static java.lang.ref.WeakReference<MainActivity> current = new java.lang.ref.WeakReference<>(null);
    private WebView webView;
    private Runnable removeSystemSplash;
    private AppUpdateNotification appUpdate;
    private Uri appOrigin;
    private FirebaseApp nativeFirebaseApp;
    private FirebaseAuth nativeFirebaseAuth;
    private boolean nativeAuthInProgress;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ArrayList<GeolocationRequest> pendingGeolocationRequests = new ArrayList<>();
    private final ArrayList<PermissionRequest> pendingMediaRequests = new ArrayList<>();
    private String[] requestedMediaPermissions;
    private String pendingNotificationPermissionRequestId;
    private ValueCallback<Uri[]> pendingFileChooser;

    private static final class GeolocationRequest {
        final String origin;
        final GeolocationPermissions.Callback callback;

        GeolocationRequest(String origin, GeolocationPermissions.Callback callback) {
            this.origin = origin;
            this.callback = callback;
        }
    }

    @Override
    @androidx.annotation.OptIn(markerClass = WebViewCompat.ExperimentalAsyncStartUp.class)
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Load Chromium in parallel with the launch layout and store lookup.
        // AndroidX delivers completion on the main thread after onCreate.
        WebViewStartUpConfig config = new WebViewStartUpConfig.Builder(ForkJoinPool.commonPool()).build();
        WebViewCompat.startUpWebView(getApplicationContext(), config, result -> {
            if (isFinishing() || isDestroyed()) return;
            createWebView();
        });
        current = new java.lang.ref.WeakReference<>(this);
        appOrigin = Uri.parse(BuildConfig.APP_ORIGIN);
        appUpdate = new AppUpdateNotification(this);
        // Show the app's branding on the first frame, before Chromium is ready.
        setContentView(R.layout.startup);
        if (android.os.Build.VERSION.SDK_INT >= 31) {
            // The system splash is centered in the window, while the activity
            // content is inset by the status and navigation bars.
            android.view.View mark = findViewById(R.id.startup_mark);
            mark.addOnLayoutChangeListener((v, l, t, r, b, oldL, oldT, oldR, oldB) -> {
                android.graphics.Insets bars = v.getRootWindowInsets().getInsets(
                        android.view.WindowInsets.Type.systemBars() | android.view.WindowInsets.Type.displayCutout());
                v.setTranslationX((bars.right - bars.left) / 2f);
                v.setTranslationY((bars.bottom - bars.top) / 2f);
            });
            getSplashScreen().setOnExitAnimationListener(splash -> {
                // Keep Android's animated surface independent of WebView's
                // first GL frames. A static system image needs the local ring.
                if (!mark.isAttachedToWindow() || !(splash.getIconView() instanceof android.view.SurfaceView)) {
                    splash.remove();
                    return;
                }
                removeSystemSplash = splash::remove;
                startupRing().stop();
                mark.setVisibility(android.view.View.INVISIBLE);
            });
        }
        startupRing().start();
    }

    private void createWebView() {
        webView = new WebView(this);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setGeolocationEnabled(true);
        settings.setSupportMultipleWindows(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUserAgentString(settings.getUserAgentString() + " MyScouteeApp/" + getPackageName() + " MyScouteeMobile/Android" + appUpdate.buildMarker());
        webView.addJavascriptInterface(new NativeAuthBridge(), "MyScouteeNativeAuth");
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false);

        ServiceWorkerController.getInstance().setServiceWorkerClient(new ServiceWorkerClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                return interceptApplicationRequest(request);
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                handleMediaRequest(request, null);
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                pendingMediaRequests.remove(request);
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> filePathCallback,
                    FileChooserParams fileChooserParams) {
                if (!isTrustedWebViewPage()) {
                    filePathCallback.onReceiveValue(null);
                    return true;
                }
                if (pendingFileChooser != null) pendingFileChooser.onReceiveValue(null);
                pendingFileChooser = filePathCallback;
                try {
                    startActivityForResult(fileChooserParams.createIntent(), FILE_CHOOSER_REQUEST);
                } catch (ActivityNotFoundException | IllegalArgumentException error) {
                    pendingFileChooser = null;
                    filePathCallback.onReceiveValue(null);
                    return true;
                }
                return true;
            }

            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                if (!isUserGesture) return false;
                WebView popup = new WebView(MainActivity.this);
                popup.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView child, WebResourceRequest request) {
                        routePopupNavigation(request.getUrl());
                        child.destroy();
                        return true;
                    }

                    @Override
                    public boolean shouldOverrideUrlLoading(WebView child, String url) {
                        routePopupNavigation(Uri.parse(url));
                        child.destroy();
                        return true;
                    }
                });
                WebViewTransport transport = (WebViewTransport) resultMsg.obj;
                transport.setWebView(popup);
                resultMsg.sendToTarget();
                return true;
            }

            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                Uri requestingOrigin = Uri.parse(origin);
                if (!isApplicationOrigin(requestingOrigin)) {
                    callback.invoke(origin, false, false);
                    return;
                }
                if (hasLocationPermission()) {
                    callback.invoke(origin, true, false);
                    return;
                }

                pendingGeolocationRequests.add(new GeolocationRequest(origin, callback));
                if (pendingGeolocationRequests.size() == 1) {
                    requestPermissions(new String[] {
                            Manifest.permission.ACCESS_COARSE_LOCATION,
                            Manifest.permission.ACCESS_FINE_LOCATION
                    }, LOCATION_PERMISSION_REQUEST);
                }
            }
        });
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageCommitVisible(WebView view, String url) {
                if (findViewById(R.id.startup) == null) return;
                // Hosts with a warmup screen signal when real content or a retry
                // page is ready. Other hosts hand off on their first visible page.
                view.evaluateJavascript("window.__myscouteeWarmup?.nativeStartup", result -> {
                    if (!"true".equals(result)) revealPage(view);
                });
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) {
                if (request.isForMainFrame()) removeStartup();
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return interceptApplicationRequest(request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return routeNavigation(request.getUrl());
            }
        });
        webView.addJavascriptInterface(new NativeShareBridge(), "MyScouteeNativeShare");
        registerClipboardPaste();
        android.widget.FrameLayout root = findViewById(R.id.app_root);
        root.addView(webView, 0);
        webView.loadUrl(BuildConfig.APP_ORIGIN + "/");
    }

    private void revealPage(WebView view) {
        if (isDestroyed() || view != webView || findViewById(R.id.startup) == null) return;
        view.postVisualStateCallback(0, new WebView.VisualStateCallback() {
            @Override
            public void onComplete(long requestId) {
                if (!isDestroyed() && view == webView) removeStartup();
            }
        });
    }

    private android.graphics.drawable.Animatable startupRing() {
        android.graphics.drawable.LayerDrawable icon =
                (android.graphics.drawable.LayerDrawable) findViewById(R.id.startup_mark).getBackground();
        return (android.graphics.drawable.Animatable) icon.findDrawableByLayerId(R.id.startup_ring);
    }

    private void removeStartup() {
        android.widget.FrameLayout root = findViewById(R.id.app_root);
        android.view.View startup = findViewById(R.id.startup);
        if (startup != null) {
            startupRing().stop();
            root.removeView(startup);
        }
        if (removeSystemSplash != null) {
            removeSystemSplash.run();
            removeSystemSplash = null;
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        appInForeground = true;
        appUpdate.showIfAllowed();
    }

    @Override
    protected void onPause() {
        appInForeground = false;
        super.onPause();
    }

    static void refreshMessagingToken() {
        MainActivity activity = current.get();
        if (activity != null && activity.isTrustedWebViewPage()) {
            activity.webView.evaluateJavascript("window.dispatchEvent(new Event('myscoutee-native-token-changed'));", null);
        }
    }

    static boolean isAppInForeground() {
        return appInForeground;
    }

    private boolean isApplicationOrigin(Uri uri) {
        return appOrigin.getScheme().equalsIgnoreCase(uri.getScheme())
                && appOrigin.getHost().equalsIgnoreCase(uri.getHost())
                && appOrigin.getPort() == uri.getPort();
    }

    private boolean routeNavigation(Uri uri) {
        if (isApplicationOrigin(uri)) return false;

        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        Intent intent;
        if ("http".equals(scheme) || "https".equals(scheme) || "geo".equals(scheme)) {
            intent = new Intent(Intent.ACTION_VIEW, uri);
        } else if ("mailto".equals(scheme) || "sms".equals(scheme)) {
            intent = new Intent(Intent.ACTION_SENDTO, uri);
        } else if ("tel".equals(scheme)) {
            intent = new Intent(Intent.ACTION_DIAL, uri);
        } else {
            return true;
        }

        try {
            startActivity(intent);
        } catch (ActivityNotFoundException ignored) {
            // Keep unsupported external destinations out of the app WebView.
        }
        return true;
    }

    private void routePopupNavigation(Uri uri) {
        if (isApplicationOrigin(uri)) {
            if (webView != null) webView.loadUrl(uri.toString());
            return;
        }
        routeNavigation(uri);
    }

    private void registerClipboardPaste() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return;
        WebViewCompat.addWebMessageListener(webView, "MyScouteeClipboard",
                java.util.Collections.singleton(BuildConfig.APP_ORIGIN), (view, message, origin, mainFrame, reply) -> {
            if (!mainFrame || !isApplicationOrigin(origin)
                    || message.getType() != androidx.webkit.WebMessageCompat.TYPE_STRING) return;
            String id = message.getData();
            if (id == null || !id.matches("[0-9]{1,16}")) return;
            if (!canPaste()) {
                reply.postMessage(id);
                return;
            }
            // The link field's Paste button is the user action. Don't prompt again.
            view.evaluateJavascript("navigator.userActivation.isActive", active ->
                    reply.postMessage(pasteReply(id, "true".equals(active) && canPaste(), this::clipboardText)));
        });
    }

    private boolean canPaste() {
        return appInForeground && hasWindowFocus() && !isFinishing() && !isDestroyed() && isTrustedWebViewPage();
    }

    static String pasteReply(String id, boolean allowed, java.util.function.Supplier<CharSequence> read) {
        CharSequence text = allowed ? read.get() : null;
        return text == null || text.toString().trim().isEmpty() ? id : id + ":" + text;
    }

    private CharSequence clipboardText() {
        ClipboardManager manager = getSystemService(ClipboardManager.class);
        try {
            ClipData clip = manager == null ? null : manager.getPrimaryClip();
            return clip == null || clip.getItemCount() == 0 ? null : clip.getItemAt(0).getText();
        } catch (SecurityException denied) {
            return null;
        }
    }

    private final class NativeShareBridge {
        @JavascriptInterface
        public void share(String title, String text, String url) {
            mainHandler.post(() -> {
                if (!isTrustedWebViewPage() || url == null) return;
                Uri sharedUri = Uri.parse(url);
                String scheme = sharedUri.getScheme();
                if (scheme == null || !("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme))) return;
                String subject = title == null || title.trim().isEmpty() ? "MyScoutee" : title.trim();
                String message = (text == null ? "" : text.trim()) + "\n\n" + sharedUri;
                Intent sendIntent = new Intent(Intent.ACTION_SEND);
                sendIntent.setType("text/plain");
                sendIntent.putExtra(Intent.EXTRA_SUBJECT, subject);
                sendIntent.putExtra(Intent.EXTRA_TEXT, message.trim());
                startActivity(Intent.createChooser(sendIntent, subject));
            });
        }
    }

    private final class NativeAuthBridge {
        @JavascriptInterface
        public void finishStartup() {
            mainHandler.post(() -> {
                if (isTrustedWebViewPage()) revealPage(webView);
            });
        }

        @JavascriptInterface
        public void checkAppUpdate() {
            mainHandler.post(() -> {
                if (!isTrustedWebViewPage()) return;
                // The bridge is visible to subframes. Read only the host page's response hint.
                webView.evaluateJavascript("window.myscouteeAvailableBuild", result -> {
                    if (!isTrustedWebViewPage()) return;
                    appUpdate.accept(result);
                    if (appInForeground) appUpdate.showIfAllowed();
                });
            });
        }

        @JavascriptInterface
        public void signIn(String provider, String configJson, String requestId) {
            if (!"google".equals(provider) && !"facebook".equals(provider)) {
                sendNativeAuthResult(requestId, null, "unsupported-provider");
                return;
            }
            mainHandler.post(() -> startNativeSignIn(provider, configJson, requestId));
        }

        @JavascriptInterface
        public void signOut() {
            mainHandler.post(() -> {
                FirebaseAuth auth = nativeFirebaseAuth;
                if (auth != null) auth.signOut();
            });
        }

        @JavascriptInterface
        public void logAuthStage(String stage) {
            if (!BuildConfig.DEBUG || stage == null || !stage.matches("[a-z-]{1,48}")) return;
            mainHandler.post(() -> Log.d(AUTH_LOG_TAG, "Web flow: " + stage));
        }

        @JavascriptInterface
        public void getNotificationPermission(String requestId) {
            mainHandler.post(() -> {
                if (!isTrustedWebViewPage()) {
                    sendNativeNotificationResult(requestId, null, null, "untrusted-origin");
                    return;
                }
                sendNativeNotificationResult(requestId, notificationPermissionStatus(), null, null);
            });
        }

        @JavascriptInterface
        public void requestNotificationPermission(String requestId) {
            mainHandler.post(() -> {
                if (!isTrustedWebViewPage()) {
                    sendNativeNotificationResult(requestId, null, null, "untrusted-origin");
                    return;
                }
                requestNativeNotificationPermission(requestId);
            });
        }

        @JavascriptInterface
        public String getPushProvider() {
            return NativeMessaging.PROVIDER;
        }

        @JavascriptInterface
        public boolean isPushConfigured() {
            return NativeMessaging.CONFIGURED;
        }

        @JavascriptInterface
        public void getMessagingToken(String requestId) {
            mainHandler.post(() -> getNativeMessagingToken(requestId));
        }
    }

    private void requestNativeNotificationPermission(String requestId) {
        if (android.os.Build.VERSION.SDK_INT < 33
                || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            sendNativeNotificationResult(requestId, notificationPermissionStatus(), null, null);
            return;
        }
        SharedPreferences preferences = getSharedPreferences("myscoutee-native-notifications", MODE_PRIVATE);
        preferences.edit().putBoolean("permission-requested", true).apply();
        pendingNotificationPermissionRequestId = requestId;
        requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, NOTIFICATION_PERMISSION_REQUEST);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != FILE_CHOOSER_REQUEST) return;
        ValueCallback<Uri[]> callback = pendingFileChooser;
        pendingFileChooser = null;
        if (callback != null) callback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
    }

    private boolean isTrustedWebViewPage() {
        Uri currentUrl = webView == null || webView.getUrl() == null ? null : Uri.parse(webView.getUrl());
        return currentUrl != null && isApplicationOrigin(currentUrl);
    }

    private String notificationPermissionStatus() {
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null && !manager.areNotificationsEnabled()) return "denied";
        if (android.os.Build.VERSION.SDK_INT < 33
                || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            return "granted";
        }
        SharedPreferences preferences = getSharedPreferences("myscoutee-native-notifications", MODE_PRIVATE);
        return preferences.getBoolean("permission-requested", false) ? "denied" : "default";
    }

    private void getNativeMessagingToken(String requestId) {
        if (!isTrustedWebViewPage()) {
            sendNativeNotificationResult(requestId, null, null, "untrusted-origin");
            return;
        }
        NativeMessaging.requestToken(this, (token, error) ->
                sendNativeNotificationResult(requestId, null, token, error));
    }

    private void sendNativeNotificationResult(String requestId, String permission, String token, String error) {
        JSONObject result = new JSONObject();
        try {
            result.put("requestId", requestId == null ? "" : requestId);
            if (permission != null) result.put("permission", permission);
            if (token != null) result.put("token", token);
            if (error != null) result.put("error", error);
        } catch (JSONException ignored) {
            return;
        }
        String encoded = JSONObject.quote(result.toString());
        mainHandler.post(() -> {
            if (webView != null) {
                webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('myscoutee-native-notification-result',{detail:JSON.parse(" + encoded + ")}));", null);
            }
        });
    }

    private void startNativeSignIn(String provider, String configJson, String requestId) {
        if (!isTrustedWebViewPage()) {
            sendNativeAuthResult(requestId, null, "untrusted-origin");
            return;
        }
        if (nativeAuthInProgress) {
            sendNativeAuthResult(requestId, null, "operation-in-progress");
            return;
        }
        try {
            FirebaseAuth auth = getNativeFirebaseAuth(new JSONObject(configJson));
            nativeAuthInProgress = true;
            if (BuildConfig.DEBUG) Log.i(AUTH_LOG_TAG, "Starting native provider sign-in: " + provider);
            OAuthProvider.Builder providerBuilder = OAuthProvider.newBuilder(provider + ".com", auth);
            if ("google".equals(provider)) {
                providerBuilder.addCustomParameter("prompt", "select_account");
            } else {
                providerBuilder.addCustomParameter("display", "popup");
            }
            Task<AuthResult> task = auth.startActivityForSignInWithProvider(this, providerBuilder.build());
            // The browser tab backgrounds this Activity. Activity-scoped Task
            // listeners are removed on stop, which drops the OAuth result.
            task.addOnSuccessListener(result -> {
                nativeAuthInProgress = false;
                AuthCredential credential = result.getCredential();
                if (credential instanceof OAuthCredential) {
                    OAuthCredential oauthCredential = (OAuthCredential) credential;
                    if (BuildConfig.DEBUG) {
                        Log.i(AUTH_LOG_TAG, "Native sign-in task succeeded for " + provider
                                + "; idToken=" + (oauthCredential.getIdToken() != null)
                                + "; accessToken=" + (oauthCredential.getAccessToken() != null));
                    }
                } else {
                    if (BuildConfig.DEBUG) {
                        Log.i(AUTH_LOG_TAG, "Native sign-in task succeeded for " + provider
                                + "; credentialPresent=" + (credential != null));
                    }
                }
                sendNativeAuthResult(requestId, credentialPayload(credential), null);
            }).addOnFailureListener(error -> {
                nativeAuthInProgress = false;
                String errorCode = error instanceof FirebaseAuthException
                        ? ((FirebaseAuthException) error).getErrorCode() : error.getClass().getSimpleName();
                if (BuildConfig.DEBUG) {
                    Log.e(AUTH_LOG_TAG, "Native sign-in task failed for " + provider + ": " + errorCode);
                }
                AuthCredential credential = error instanceof FirebaseAuthUserCollisionException
                        ? ((FirebaseAuthUserCollisionException) error).getUpdatedCredential() : null;
                if (credential instanceof OAuthCredential) {
                    sendNativeAuthResult(requestId, credentialPayload(credential), null);
                } else {
                    String code = error instanceof FirebaseAuthException
                            ? ((FirebaseAuthException) error).getErrorCode()
                            : "native-auth-failed";
                    sendNativeAuthResult(requestId, null, code);
                }
            });
        } catch (Exception error) {
            nativeAuthInProgress = false;
            if (BuildConfig.DEBUG) {
                Log.e(AUTH_LOG_TAG, "Native sign-in setup failed for " + provider
                        + ": " + error.getClass().getSimpleName());
            }
            sendNativeAuthResult(requestId, null, "native-auth-configuration-invalid");
        }
    }

    private FirebaseAuth getNativeFirebaseAuth(JSONObject config) throws JSONException {
        String apiKey = config.optString("apiKey", "").trim();
        FirebaseOptions nativeOptions = FirebaseOptions.fromResource(this);
        if (nativeOptions == null) throw new IllegalArgumentException("Firebase is not configured");
        String appId = nativeOptions.getApplicationId().trim();
        String projectId = config.optString("projectId", "").trim();
        String nativeProjectId = nativeOptions.getProjectId();
        if (apiKey.isEmpty() || appId.isEmpty() || projectId.isEmpty()
                || !projectId.equals(nativeProjectId)) {
            throw new IllegalArgumentException("Firebase runtime configuration is incomplete");
        }
        if (nativeFirebaseApp == null) {
            FirebaseOptions options = new FirebaseOptions.Builder()
                    .setApiKey(apiKey)
                    .setApplicationId(appId)
                    .setProjectId(projectId)
                    .setStorageBucket(nativeOptions.getStorageBucket())
                    .setGcmSenderId(nativeOptions.getGcmSenderId())
                    .build();
            nativeFirebaseApp = FirebaseApp.initializeApp(this, options, "myscoutee-native-auth");
            nativeFirebaseAuth = FirebaseAuth.getInstance(nativeFirebaseApp);
        } else if (!apiKey.equals(nativeFirebaseApp.getOptions().getApiKey())
                || !appId.equals(nativeFirebaseApp.getOptions().getApplicationId())
                || !projectId.equals(nativeFirebaseApp.getOptions().getProjectId())) {
            nativeFirebaseApp.delete();
            nativeFirebaseApp = null;
            nativeFirebaseAuth = null;
            return getNativeFirebaseAuth(config);
        }
        return nativeFirebaseAuth;
    }

    private JSONObject credentialPayload(AuthCredential credential) {
        JSONObject payload = new JSONObject();
        if (credential instanceof OAuthCredential) {
            OAuthCredential oauthCredential = (OAuthCredential) credential;
            try {
                payload.put("providerId", oauthCredential.getProvider());
                if (oauthCredential.getIdToken() != null) payload.put("idToken", oauthCredential.getIdToken());
                if (oauthCredential.getAccessToken() != null) payload.put("accessToken", oauthCredential.getAccessToken());
                if (oauthCredential.getSecret() != null) payload.put("secret", oauthCredential.getSecret());
            } catch (JSONException ignored) {
                return null;
            }
        }
        return payload;
    }

    private void sendNativeAuthResult(String requestId, JSONObject credential, String error) {
        JSONObject result = new JSONObject();
        try {
            result.put("requestId", requestId == null ? "" : requestId);
            if (credential != null) result.put("credential", credential);
            if (error != null) result.put("error", error);
        } catch (JSONException ignored) {
            return;
        }
        String encoded = JSONObject.quote(result.toString());
        mainHandler.post(() -> {
            if (webView != null) {
                webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('myscoutee-native-auth-result',{detail:JSON.parse(" + encoded + ")}));", null);
            }
        });
    }

    private WebResourceResponse interceptApplicationRequest(WebResourceRequest request) {
        Uri uri = request.getUrl();
        // Server-owned provider documents can share the app origin; keep them out of the APK shell fallback.
        if (!isApplicationOrigin(uri) || isEmbeddedHtmlDocumentRequest(request)) {
            return null;
        }

        String path = uri.getPath() == null ? "/" : uri.getPath();
        if (path.equals("/..") || path.startsWith("/../") || path.contains("/../")
                || path.indexOf('\\') >= 0) {
            return new WebResourceResponse("text/plain", "UTF-8", 400, "Bad Request", null, null);
        }
        if (WebAssets.serverOwned(path, BuildConfig.SERVER_PATHS)) return null;

        String assetPath = path.equals("/") ? "index.html" : path.substring(1);
        try {
            return assetResponse(assetPath);
        } catch (IOException missingAsset) {
            if (path.startsWith("/media/")) return null;
            if (!WebAssets.BINARY.equals(WebAssets.mimeType(assetPath))) {
                return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", null, null);
            }
            try {
                return assetResponse("index.html");
            } catch (IOException missingEntryPoint) {
                return new WebResourceResponse("text/plain", "UTF-8", 503, "Frontend bundle missing", null, null);
            }
        }
    }

    private boolean isEmbeddedHtmlDocumentRequest(WebResourceRequest request) {
        if (request.isForMainFrame()) return false;
        for (java.util.Map.Entry<String, String> header : request.getRequestHeaders().entrySet()) {
            if ("accept".equalsIgnoreCase(header.getKey())) {
                return header.getValue() != null
                        && header.getValue().toLowerCase(Locale.ROOT).contains("text/html");
            }
        }
        return false;
    }

    private boolean hasLocationPermission() {
        return checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private void handleMediaRequest(PermissionRequest request, String[] justRequested) {
        String[] resources = request.getResources();
        if (!isTrustedWebViewPage() || !isApplicationOrigin(request.getOrigin())
                || resources == null || resources.length == 0) {
            request.deny();
            return;
        }

        ArrayList<String> missing = new ArrayList<>(2);
        for (String resource : resources) {
            String permission;
            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)) {
                permission = Manifest.permission.CAMERA;
            } else if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) {
                permission = Manifest.permission.RECORD_AUDIO;
            } else {
                request.deny();
                return;
            }
            if (checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) continue;
            // A second WebView request can arrive while Android is showing a dialog.
            // Ask for any additional permission, but never repeat a rejected prompt.
            if (justRequested != null && java.util.Arrays.asList(justRequested).contains(permission)) {
                request.deny();
                return;
            }
            if (!missing.contains(permission)) missing.add(permission);
        }
        if (missing.isEmpty()) {
            request.grant(resources);
            return;
        }
        pendingMediaRequests.add(request);
        if (requestedMediaPermissions == null) {
            requestedMediaPermissions = missing.toArray(new String[0]);
            requestPermissions(requestedMediaPermissions, MEDIA_PERMISSION_REQUEST);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == NOTIFICATION_PERMISSION_REQUEST) {
            String requestId = pendingNotificationPermissionRequestId;
            pendingNotificationPermissionRequestId = null;
            if (appInForeground) appUpdate.showIfAllowed();
            sendNativeNotificationResult(requestId, notificationPermissionStatus(), null, null);
            return;
        }
        if (requestCode == MEDIA_PERMISSION_REQUEST) {
            String[] justRequested = requestedMediaPermissions;
            requestedMediaPermissions = null;
            ArrayList<PermissionRequest> requests = new ArrayList<>(pendingMediaRequests);
            pendingMediaRequests.clear();
            for (PermissionRequest request : requests) {
                handleMediaRequest(request, justRequested);
            }
            return;
        }
        if (requestCode != LOCATION_PERMISSION_REQUEST) return;

        boolean granted = hasLocationPermission();
        for (GeolocationRequest request : pendingGeolocationRequests) {
            request.callback.invoke(request.origin, granted && isApplicationOrigin(Uri.parse(request.origin)), false);
        }
        pendingGeolocationRequests.clear();
        if (pendingFileChooser != null) {
            pendingFileChooser.onReceiveValue(null);
            pendingFileChooser = null;
        }
    }

    private WebResourceResponse assetResponse(String path) throws IOException {
        String mimeType = WebAssets.mimeType(path);
        return new WebResourceResponse(mimeType, mimeType.startsWith("text/") || mimeType.contains("javascript") ? "UTF-8" : null,
                getAssets().open("www/" + path));
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        removeStartup();
        if (current.get() == this) current.clear();
        for (GeolocationRequest request : pendingGeolocationRequests) {
            request.callback.invoke(request.origin, false, false);
        }
        pendingGeolocationRequests.clear();
        for (PermissionRequest request : pendingMediaRequests) {
            request.deny();
        }
        pendingMediaRequests.clear();
        if (webView != null) {
            ServiceWorkerController.getInstance().setServiceWorkerClient(null);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
