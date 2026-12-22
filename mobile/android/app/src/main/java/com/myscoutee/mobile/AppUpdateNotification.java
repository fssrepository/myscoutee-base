package com.myscoutee.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;

final class AppUpdateNotification {
    private static final String CHANNEL_ID = "myscoutee-app-updates";
    private static final int NOTICE_ID = 1;
    private final String store;
    private final SharedPreferences preferences;
    private final NotificationManager manager;
    private final Context context;
    private int pending;

    AppUpdateNotification(Context context) {
        this.context = context;
        store = MobileBuild.channel(BuildConfig.HUAWEI_STORE, installer(context));
        preferences = context.getSharedPreferences(CHANNEL_ID, Context.MODE_PRIVATE);
        manager = context.getSystemService(NotificationManager.class);
        if (manager != null && preferences.getInt(store, 0) <= BuildConfig.VERSION_CODE) {
            manager.cancel(CHANNEL_ID, NOTICE_ID);
        }
    }

    @SuppressWarnings("deprecation")
    private static String installer(Context context) {
        PackageManager packages = context.getPackageManager();
        if (Build.VERSION.SDK_INT < 30) return packages.getInstallerPackageName(context.getPackageName());
        try {
            return packages.getInstallSourceInfo(context.getPackageName()).getInstallingPackageName();
        } catch (PackageManager.NameNotFoundException ignored) {
            return null;
        }
    }

    String buildMarker() {
        return " MyScouteeBuild/" + store + "/" + BuildConfig.VERSION_CODE;
    }

    void accept(String result) {
        int next = MobileBuild.newer(result, store, BuildConfig.VERSION_CODE, preferences.getInt(store, 0));
        pending = Math.max(pending, next);
    }

    void showIfAllowed() {
        if (pending == 0 || manager == null || !manager.areNotificationsEnabled()) return;
        if (preferences.getInt(store, 0) >= pending) {
            pending = 0;
            return;
        }
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID,
                context.getString(R.string.update_channel), NotificationManager.IMPORTANCE_LOW);
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
        if (manager.getNotificationChannel(CHANNEL_ID).getImportance() == NotificationManager.IMPORTANCE_NONE) return;
        PendingIntent open = PendingIntent.getActivity(context, 0, destination(),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_update)
                .setContentTitle(context.getString(R.string.update_available))
                .setContentText(context.getString(R.string.update_action, context.getApplicationInfo().loadLabel(context.getPackageManager())))
                .setContentIntent(open)
                .setCategory(Notification.CATEGORY_STATUS)
                .setOnlyAlertOnce(true)
                .setAutoCancel(true)
                .build();
        try {
            manager.notify(CHANNEL_ID, NOTICE_ID, notification);
            preferences.edit().putInt(store, pending).apply();
            pending = 0;
        } catch (SecurityException ignored) {
            // Notification permission may have changed since the foreground check.
        }
    }

    private Intent destination() {
        String id = context.getPackageName();
        if ("play".equals(store)) {
            return new Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=" + id));
        }
        if ("huawei".equals(store)) {
            return new Intent(Intent.ACTION_VIEW, Uri.parse("appmarket://details?id=" + id))
                    .setPackage("com.huawei.appmarket");
        }
        return new Intent(Intent.ACTION_VIEW, Uri.parse(BuildConfig.RELEASE_URL));
    }
}
