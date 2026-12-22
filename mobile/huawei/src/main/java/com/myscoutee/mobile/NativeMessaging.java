package com.myscoutee.mobile;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import com.huawei.hms.aaid.HmsInstanceId;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.BiConsumer;

final class NativeMessaging {
    static final String PROVIDER = "huawei";
    static final boolean CONFIGURED = !BuildConfig.HUAWEI_APP_ID.isEmpty();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();
    private static CompletableFuture<String> pending;

    // Older EMUI versions return no token and complete through HmsMessageService instead.
    static void requestToken(Context context, BiConsumer<String, String> result) {
        if (!CONFIGURED) {
            result.accept(null, "missing-huawei-configuration");
            return;
        }
        if (pending == null) {
            CompletableFuture<String> request = new CompletableFuture<>();
            pending = request;
            request.whenComplete((token, error) -> {
                if (pending == request) pending = null;
            });
            MAIN.postDelayed(() -> request.completeExceptionally(new IllegalStateException()), 25000);
            Context app = context.getApplicationContext();
            WORKER.execute(() -> {
                try {
                    String token = HmsInstanceId.getInstance(app).getToken(BuildConfig.HUAWEI_APP_ID, "HCM");
                    if (token != null && !token.isEmpty()) MAIN.post(() -> request.complete(token));
                } catch (Exception error) {
                    MAIN.post(() -> request.completeExceptionally(error));
                }
            });
        }
        pending.whenComplete((token, error) -> result.accept(token, error == null ? null : "huawei-token-unavailable"));
    }

    static void tokenChanged(String token) {
        MAIN.post(() -> {
            if (pending != null) {
                if (token == null || token.isEmpty()) pending.completeExceptionally(new IllegalStateException());
                else pending.complete(token);
            } else if (token != null && !token.isEmpty()) {
                MainActivity.refreshMessagingToken();
            }
        });
    }
}
