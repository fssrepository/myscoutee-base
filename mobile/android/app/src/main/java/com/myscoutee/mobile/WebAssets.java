package com.myscoutee.mobile;

import java.util.Locale;

final class WebAssets {
    static final String BINARY = "application/octet-stream";

    private WebAssets() {}

    static boolean serverOwned(String path, String[] serverPaths) {
        if (path.equals("/api") || path.startsWith("/api/") || path.equals("/media")) return true;
        for (String prefix : serverPaths) {
            if (path.equals(prefix) || path.startsWith(prefix + "/")) return true;
        }
        // Angular emits the packaged fonts alongside the server's media namespace.
        return path.startsWith("/media/") && (path.indexOf('/', "/media/".length()) >= 0
                || !mimeType(path).startsWith("font/"));
    }

    static String mimeType(String path) {
        String lowerPath = path.toLowerCase(Locale.ROOT);
        if (lowerPath.endsWith(".html")) return "text/html";
        if (lowerPath.endsWith(".js")) return "application/javascript";
        if (lowerPath.endsWith(".css")) return "text/css";
        if (lowerPath.endsWith(".json")) return "application/json";
        if (lowerPath.endsWith(".svg")) return "image/svg+xml";
        if (lowerPath.endsWith(".png")) return "image/png";
        if (lowerPath.endsWith(".jpg") || lowerPath.endsWith(".jpeg")) return "image/jpeg";
        if (lowerPath.endsWith(".webp")) return "image/webp";
        if (lowerPath.endsWith(".ico")) return "image/x-icon";
        if (lowerPath.endsWith(".woff2")) return "font/woff2";
        if (lowerPath.endsWith(".woff")) return "font/woff";
        if (lowerPath.endsWith(".wasm")) return "application/wasm";
        return BINARY;
    }
}
