package com.myscoutee.mobile;

import android.app.Application;
import com.huawei.agconnect.AGConnectInstance;
import com.huawei.agconnect.AGConnectOptionsBuilder;

public final class HuaweiApplication extends Application {
    @Override public void onCreate() {
        super.onCreate();
        if (BuildConfig.HUAWEI_APP_ID.isEmpty()) return;
        AGConnectInstance.initialize(this, new AGConnectOptionsBuilder()
                .setAppId(BuildConfig.HUAWEI_APP_ID)
                .setCPId(BuildConfig.HUAWEI_CP_ID)
                .setProductId(BuildConfig.HUAWEI_PRODUCT_ID)
                .setPackageName(getPackageName()));
    }
}
