package com.myscoutee.mobile;

import org.junit.Test;
import static org.junit.Assert.assertEquals;

public class MobileBuildTest {
    @Test public void keepsDirectInstallsAndBothStoresSeparate() {
        assertEquals("apk", MobileBuild.channel(false, null));
        assertEquals("play", MobileBuild.channel(false, "com.android.vending"));
        assertEquals("huawei", MobileBuild.channel(true, null));
        assertEquals("huawei", MobileBuild.channel(true, "com.android.vending"));
    }

    @Test public void onlyNewerPublishedBuildsOfThisDistributionQualify() {
        assertEquals(10, MobileBuild.newer("\"apk/10\"", "apk", 2, 9));
        assertEquals(0, MobileBuild.newer("\"play/10\"", "play", 10, 0));
        assertEquals(0, MobileBuild.newer("\"huawei/7\"", "huawei", 1, 7));
        for (String invalid : new String[]{null, "null", "\"apk/1\"", "\"apk/0\"", "\"play/20\"",
                "\"apk/2.1\"", "\"apk/2147483648\"", "\"apk/9/other\"", "\"apk/9?open=other\""}) {
            assertEquals(0, MobileBuild.newer(invalid, "apk", 2, 0));
        }
    }
}
