package com.raxim.myscoutee.domain.accounts.service;

import org.bson.Document;
import java.util.Collection;
import java.util.List;
import java.util.Objects;
import java.util.Set;

import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.util.StringUtils;

import com.raxim.myscoutee.domain.accounts.api.AccountNotifications;
import com.raxim.myscoutee.domain.accounts.api.PushDestination;
import com.raxim.myscoutee.domain.accounts.api.NotificationProfile;
import com.raxim.myscoutee.domain.accounts.repository.NotificationProfiles;

public abstract class AccountNotificationDelivery<P extends NotificationProfile<D>, D extends NotificationProfile.Device>
        implements AccountNotifications {
    private final Class<P> profileType;
    private final NotificationProfiles<P> users;
    private final MongoTemplate mongo;

    protected AccountNotificationDelivery(Class<P> profileType, NotificationProfiles<P> users, MongoTemplate mongo) {
        this.profileType = profileType;
        this.users = users;
        this.mongo = mongo;
    }

    @Override
    public List<Recipient> recipients(Collection<String> profileIds) {
        if (profileIds.isEmpty()) return List.of();
        return users.findByUserIdIn(profileIds).stream().map(user -> {
            var location = user.getLocationCoordinates();
            boolean located = location != null && location.latitude() != null && location.longitude() != null
                    && Double.isFinite(location.latitude()) && Double.isFinite(location.longitude());
            var devices = user.getDevices() == null ? List.<Device>of() : user.getDevices().stream()
                    .filter(Objects::nonNull)
                    .map(AccountNotificationDelivery::destination)
                    .filter(Objects::nonNull)
                    .toList();
            return new Recipient(user.getUserId(), user.getAccountUserId(), user.getWorkspaceGroupId(), located, devices, user.getBlockedUserIds());
        }).toList();
    }

    private static Device destination(NotificationProfile.Device device) {
        try {
            String address = PushDestination.deliveryAddress(normalize(device.getPlatform()), device.pushAddress());
            return new Device(normalize(device.getDeviceId()), address, Boolean.TRUE.equals(device.getNotificationsEnabled()));
        } catch (IllegalArgumentException invalid) {
            return null;
        }
    }

    private static String normalize(String value) { return value == null ? "" : value.trim(); }

    @Override
    public List<Sender> senders(Collection<String> profileIds) {
        if (profileIds.isEmpty()) return List.of();
        return users.findByUserIdIn(profileIds).stream().filter(Objects::nonNull)
                .map(user -> new Sender(user.getUserId(), user.getName(), user.getImages() == null ? null
                        : user.getImages().stream().filter(StringUtils::hasText).map(String::trim).findFirst().orElse(null)))
                .toList();
    }

    @Override
    public List<RoleRecipient> roleRecipients(Collection<String> emails) {
        if (emails.isEmpty()) return List.of();
        return users.findByEmailIn(emails).stream()
                .filter(user -> StringUtils.hasText(user.getUserId()) && !StringUtils.hasText(user.getWorkspaceGroupId())
                        && !"D".equals(user.getStatus()))
                .map(user -> new RoleRecipient(user.getUserId(), user.getEmail(), user.isOperator())).toList();
    }

    @Override
    public String notificationAccountId(String profileId) {
        return users.findByUserId(profileId).map(user -> StringUtils.hasText(user.getAccountUserId())
                ? user.getAccountUserId() : profileId).orElse(profileId);
    }

    @Override
    public boolean muted(String accountId) {
        return users.findByUserId(accountId).map(NotificationProfile::getNotificationPreferences)
                .map(NotificationProfile.Preferences::muted).map(Boolean.TRUE::equals).orElse(false);
    }

    @Override
    public void setMuted(String accountId, boolean muted) {
        mongo.updateFirst(Query.query(Criteria.where("userId").is(accountId)),
                new Update().set("notificationPreferences.muted", muted), profileType);
    }

    @Override
    public void incrementUnreadCounter(String accountId, int delta) {
        if (delta == 0) return;
        mongo.updateFirst(Query.query(Criteria.where("userId").is(accountId)),
                new Update().inc("activities.notifications", delta), profileType);
    }

    @Override
    public TokenCleanup removeInvalidPushTokens(Collection<String> accountIds, Set<String> invalidTokens) {
        if (accountIds.isEmpty() || invalidTokens.isEmpty()) return new TokenCleanup(0, 0);
        int removed = 0, changed = 0;
        String collection = mongo.getCollectionName(profileType);
        Query lookup = Query.query(Criteria.where("userId").in(accountIds));
        lookup.fields().include("devices");
        for (Document owner : mongo.find(lookup, Document.class, collection)) {
            int count = AccountDeviceService.updateDevices(mongo, collection, owner, rows -> {
                int before = rows.size();
                rows.removeIf(item -> item instanceof Document device && rejected(device, invalidTokens));
                return before - rows.size();
            });
            if (count > 0) {
                removed += count;
                changed++;
            }
        }
        return new TokenCleanup(removed, changed);
    }

    private static boolean rejected(Document device, Set<String> invalidTokens) {
        try {
            var destination = PushDestination.of(text(device, "firebaseToken"), text(device, "huaweiToken"));
            return invalidTokens.contains(PushDestination.deliveryAddress(text(device, "platform"), destination.address()));
        } catch (IllegalArgumentException invalid) {
            // A malformed registration cannot be attributed to the rejected address.
            return false;
        }
    }

    private static String text(Document device, String field) {
        return device.get(field) instanceof String value ? value.trim() : "";
    }
}
