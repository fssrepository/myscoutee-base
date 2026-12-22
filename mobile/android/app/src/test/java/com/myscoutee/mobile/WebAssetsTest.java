package com.myscoutee.mobile;

import org.junit.Test;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class WebAssetsTest {
    private static final String[] SERVER_PATHS = {"/provider"};

    @Test public void servesBundledFontsWithTheirWebViewMimeTypes() {
        for (String extension : new String[]{"woff", "woff2"}) {
            String path = "/media/material-icons-LEZCGFVT." + extension;
            assertFalse(WebAssets.serverOwned(path, SERVER_PATHS));
            assertEquals("font/" + extension, WebAssets.mimeType(path));
        }
        assertFalse(WebAssets.serverOwned("/media/roboto-latin-400-normal-LOX3CHMS.woff2", SERVER_PATHS));
        assertFalse(WebAssets.serverOwned("/assets/icon/favicon.ico", SERVER_PATHS));
        assertFalse(WebAssets.serverOwned("/entry", SERVER_PATHS));
    }

    @Test public void leavesPublicAndUploadedMediaAndExplicitRoutesOnTheServer() {
        for (String path : new String[]{"/media", "/media/public", "/media/profile.webp",
                "/media/users/file.woff2", "/api", "/api/font.woff", "/provider", "/provider/callback"}) {
            assertTrue(path, WebAssets.serverOwned(path, SERVER_PATHS));
        }
        assertTrue(WebAssets.serverOwned("/media/file.woff2", new String[]{"/media"}));
    }
}
