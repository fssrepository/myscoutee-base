package com.myscoutee.mobile;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class MobileBuild {
    private static final Pattern HINT = Pattern.compile("\"(apk|play|huawei)/([1-9][0-9]{0,9})\"");

    static String channel(boolean huawei, String installer) {
        if (huawei) return "huawei";
        return "com.android.vending".equals(installer) ? "play" : "apk";
    }

    // evaluateJavascript returns a JSON-encoded string from the main frame.
    static int newer(String result, String channel, int installed, int previous) {
        if (result == null) return 0;
        Matcher hint = HINT.matcher(result);
        if (!hint.matches() || !channel.equals(hint.group(1))) return 0;
        long build = Long.parseLong(hint.group(2));
        return build > Math.max(installed, previous) && build <= Integer.MAX_VALUE ? (int) build : 0;
    }
}
