package com.myscoutee.mobile;

import android.content.Context;
import com.google.firebase.messaging.FirebaseMessaging;
import java.util.function.BiConsumer;

final class NativeMessaging {
    static final String PROVIDER = "firebase";
    static final boolean CONFIGURED = BuildConfig.FIREBASE_CONFIGURED;

    static void requestToken(Context context, BiConsumer<String, String> result) {
        if (!CONFIGURED) {
            result.accept(null, "not-configured");
            return;
        }
        try {
            FirebaseMessaging.getInstance().getToken()
                    .addOnSuccessListener(token -> result.accept(token, null))
                    .addOnFailureListener(error -> result.accept(null, error.getClass().getSimpleName()));
        } catch (Exception error) {
            result.accept(null, error.getClass().getSimpleName());
        }
    }
}
