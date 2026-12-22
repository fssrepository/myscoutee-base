package com.myscoutee.mobile;

import android.os.Bundle;
import com.huawei.hms.push.HmsMessageService;

public final class HuaweiMessagingService extends HmsMessageService {
    @Override public void onNewToken(String token, Bundle extras) {
        NativeMessaging.tokenChanged(token);
    }

    @Override public void onTokenError(Exception error, Bundle extras) {
        NativeMessaging.tokenChanged(null);
    }
}
