package com.myscoutee.mobile;

import org.junit.Test;
import static org.junit.Assert.assertEquals;

public class ClipboardPasteTest {
    @Test public void repliesToTheRequestingFieldWithTheFullLink() {
        assertEquals("12:https://example.org/a:b", MainActivity.pasteReply("12", true, () -> "https://example.org/a:b"));
    }

    @Test public void neverReadsWithoutAnActiveUserGesture() {
        assertEquals("8", MainActivity.pasteReply("8", false, () -> {
            throw new AssertionError("Unexpected clipboard read");
        }));
    }

    @Test public void preservesTheFieldIfThereIsNoClipboardText() {
        assertEquals("7", MainActivity.pasteReply("7", true, () -> null));
        assertEquals("7", MainActivity.pasteReply("7", true, () -> "  "));
    }
}
