package com.raxim.myscoutee.domain.access.security;

import com.raxim.myscoutee.domain.accounts.api.FriendshipReads;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import org.springframework.web.util.UriUtils;

public abstract class MediaVisibility {
    private final FriendshipReads friendships;

    MediaVisibility(FriendshipReads friendships) {
        this.friendships = friendships;
    }

    boolean visible(String visibility, String owner, String viewer) {
        if (viewer.equals(owner)) return true;
        String value = visibility == null ? "" : visibility.trim().toLowerCase(Locale.ROOT);
        return switch (value) {
            case "", "public" -> true;
            case "friends only" -> friendships.pairExists(owner, viewer);
            default -> false;
        };
    }

    List<String> variantUrls(String key, boolean image) {
        List<String> keys = new ArrayList<>(List.of(key));
        if (image) {
            String group = key.substring(0, key.lastIndexOf('/') + 1);
            for (String name : List.of("original", "small.webp", "medium.webp", "large.webp")) keys.add(group + name);
        }
        List<String> urls = new ArrayList<>();
        for (String value : keys) {
            String encoded = UriUtils.encodeQueryParam(value, StandardCharsets.UTF_8);
            for (String prefix : List.of("/api/media/private?key=", "/media/private?key=", "/media/public?key=", "/api/media/public?key=")) {
                urls.add(prefix + encoded);
            }
        }
        return urls;
    }
}
