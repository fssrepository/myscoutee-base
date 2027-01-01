package com.raxim.myscoutee.domain.accounts.service;

import com.raxim.myscoutee.domain.accounts.api.AccountDevices;
import com.raxim.myscoutee.domain.accounts.api.PushDestination;
import com.raxim.myscoutee.domain.accounts.document.UserProfile;
import com.raxim.myscoutee.domain.accounts.document.UserProfile.UserDeviceRecord;
import com.raxim.myscoutee.domain.accounts.repository.AccountProfiles;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.function.Predicate;
import java.util.function.ToIntFunction;
import org.bson.Document;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;

@Service
public class AccountDeviceService<P extends UserProfile> implements AccountDevices {
    private final AccountProfiles<P> users;
    private final MongoTemplate mongo;

    public AccountDeviceService(AccountProfiles<P> users) {
        this(users, null);
    }

    @Autowired
    public AccountDeviceService(AccountProfiles<P> users, MongoTemplate mongo) {
        this.users = users;
        this.mongo = mongo;
    }

    @Override
    public void register(String userId, String deviceId, String token, String platform, Boolean enabled) {
        boolean huawei = PushDestination.HUAWEI_PLATFORM.equals(platform);
        PushDestination destination = huawei ? PushDestination.of(null, token) : PushDestination.of(token, null);
        String address = destination.address();
        String now = Instant.now().toString();
        var record = new UserDeviceRecord();
        record.setDeviceId(StringUtils.hasText(deviceId) ? deviceId
                : UUID.nameUUIDFromBytes(address.getBytes(StandardCharsets.UTF_8)).toString());
        record.setPlatform(normalize(platform));
        if (huawei) record.setHuaweiToken(destination.token());
        else record.setFirebaseToken(destination.token());
        record.setNotificationsEnabled(enabled == null || enabled);
        record.setLastRegisteredAtIso(now);
        record.setLastSeenAtIso(now);
        update(userId, device -> (StringUtils.hasText(deviceId) && deviceId.equals(normalize(device.getDeviceId())))
                || (storedAddress(device).equals(address) && StringUtils.hasText(address)), record);
    }

    @Override
    public void remove(String userId, String deviceId, String address) {
        update(userId, device -> {
            if (StringUtils.hasText(deviceId) && !deviceId.equals(normalize(device.getDeviceId()))) return false;
            String current = storedAddress(device);
            return StringUtils.hasText(address) ? address.equals(current) : StringUtils.hasText(deviceId);
        }, null);
    }

    private static String storedAddress(UserDeviceRecord device) {
        try {
            return device.pushAddress();
        } catch (IllegalArgumentException invalid) {
            throw new DataIntegrityViolationException("Invalid stored device address", invalid);
        }
    }

    private static <T> boolean change(List<T> rows, Predicate<T> matches, T replacement) {
        if (replacement == null) return rows.removeIf(matches);
        for (int i = 0; i < rows.size(); i++) {
            if (matches.test(rows.get(i))) {
                rows.set(i, replacement);
                return true;
            }
        }
        rows.add(replacement);
        return true;
    }

    private void update(String userId, Predicate<UserDeviceRecord> matches, UserDeviceRecord replacement) {
        // Keep the repository-only constructor usable by existing standalone consumers.
        if (mongo == null) {
            P user = users.findByUserId(userId).orElse(null);
            if (user == null) return;
            var rows = new ArrayList<>(user.getDevices());
            if (change(rows, device -> device == null ? replacement == null : matches.test(device), replacement)) {
                user.setDevices(rows);
                users.save(user);
            }
            return;
        }

        // Preserve the exact BSON order and unknown fields of other installations.
        String collection = mongo.getCollectionName(AccountProfiles.profileType(users));
        Query lookup = Query.query(Criteria.where("userId").is(userId));
        lookup.fields().include("devices");
        var record = replacement == null ? null : new Document();
        if (record != null) {
            mongo.getConverter().write(replacement, record);
            record.remove("_class");
        }
        updateDevices(mongo, collection, mongo.findOne(lookup, Document.class, collection), rows ->
                change(rows, item -> item instanceof Document device
                        ? matches.test(mongo.getConverter().read(UserDeviceRecord.class, device))
                        : replacement == null, record) ? 1 : 0);
    }

    static int updateDevices(MongoTemplate mongo, String collection, Document owner, ToIntFunction<List<Object>> change) {
        while (owner != null) {
            Object before = owner.get("devices");
            var rows = new ArrayList<Object>(before instanceof List<?> list ? list : List.of());
            int count = change.applyAsInt(rows);
            if (count == 0) return 0;
            Query expected = Query.query(Criteria.where("_id").is(owner.get("_id")).and("devices").is(before));
            if (mongo.updateFirst(expected, Update.update("devices", rows), collection).getMatchedCount() > 0) return count;
            Query latest = Query.query(Criteria.where("_id").is(owner.get("_id")));
            latest.fields().include("devices");
            owner = mongo.findOne(latest, Document.class, collection);
        }
        return 0;
    }

    private static String normalize(String value) { return value == null ? "" : value.trim(); }
}
