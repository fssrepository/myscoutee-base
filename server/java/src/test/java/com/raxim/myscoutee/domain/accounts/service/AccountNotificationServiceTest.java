package com.raxim.myscoutee.domain.accounts.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.*;

import com.mongodb.client.result.UpdateResult;
import org.bson.Document;
import org.springframework.data.mongodb.core.convert.MappingMongoConverter;
import org.springframework.data.mongodb.core.convert.NoOpDbRefResolver;
import org.springframework.data.mongodb.core.mapping.MongoMappingContext;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.Set;

import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;

import com.raxim.myscoutee.domain.accounts.document.Users;
import com.raxim.myscoutee.domain.accounts.api.PushDestination;
import com.raxim.myscoutee.domain.accounts.repository.UsersRepository;

@Tag("standard")
class AccountNotificationServiceTest {
    private final UsersRepository users = mock(UsersRepository.class);
    private final MongoTemplate mongo = mock(MongoTemplate.class);
    private final AccountNotificationService<Users> service = new AccountNotificationService<>(users, mongo);

    private AccountDeviceService<Users> deviceRegistry() {
        var mapping = new MongoMappingContext();
        mapping.afterPropertiesSet();
        var converter = new MappingMongoConverter(NoOpDbRefResolver.INSTANCE, mapping);
        converter.afterPropertiesSet();
        when(mongo.getConverter()).thenReturn(converter);
        when(mongo.getCollectionName(Users.class)).thenReturn("users");
        return new AccountDeviceService<>(users, mongo);
    }

    @Test
    void deviceRegistrationRetriesOnlyTheDevicesFieldAndPreservesConcurrentRows() {
        var registry = deviceRegistry();
        var phone = new Document("deviceId", "phone").append("firebaseToken", "one");
        var other = new Document("huaweiToken", "two").append("deviceId", "other").append("custom", true);
        var before = List.of(false, other, phone);
        when(mongo.findOne(any(Query.class), eq(Document.class), eq("users")))
                .thenReturn(new Document("_id", 42), new Document("_id", 42).append("devices", before));
        when(mongo.updateFirst(any(Query.class), any(Update.class), eq("users")))
                .thenReturn(UpdateResult.acknowledged(0, 0L, null), UpdateResult.acknowledged(1, 1L, null));
        registry.register("b", "phone", "two", "ios-native", false);
        var reads = ArgumentCaptor.forClass(Query.class);
        verify(mongo, times(2)).findOne(reads.capture(), eq(Document.class), eq("users"));
        assertThat(reads.getAllValues().getFirst().getQueryObject()).isEqualTo(new Document("userId", "b"));
        assertThat(reads.getValue().getQueryObject()).isEqualTo(new Document("_id", 42));
        assertThat(reads.getValue().getFieldsObject()).isEqualTo(new Document("devices", 1));
        var match = ArgumentCaptor.forClass(Query.class);
        var update = ArgumentCaptor.forClass(Update.class);
        verify(mongo, times(2)).updateFirst(match.capture(), update.capture(), eq("users"));
        assertThat(match.getAllValues().getFirst().getQueryObject()).isEqualTo(new Document("_id", 42).append("devices", null));
        assertThat(match.getValue().getQueryObject()).isEqualTo(new Document("_id", 42).append("devices", before));
        var fields = update.getValue().getUpdateObject().get("$set", Document.class);
        assertThat(fields.keySet()).containsExactly("devices");
        var rows = fields.getList("devices", Object.class);
        assertThat(rows).hasSize(3).startsWith(false, other);
        var record = (Document) rows.getLast();
        assertThat(record).containsEntry("deviceId", "phone").containsEntry("firebaseToken", "two")
                .containsEntry("platform", "ios-native").containsEntry("notificationsEnabled", false)
                .doesNotContainKeys("huaweiToken", "_class");
        assertThat(record.getString("lastSeenAtIso")).isNotBlank().isEqualTo(record.getString("lastRegisteredAtIso"));
        verifyNoInteractions(users);
    }

    @Test
    void deviceRemovalRechecksRotatedTokenAndHandlesMissingOrCorruptStorage() {
        var registry = deviceRegistry();
        var old = new Document("deviceId", "phone").append("firebaseToken", "one");
        var rotated = new Document("deviceId", "phone").append("firebaseToken", "new");
        var other = new Document("deviceId", "second").append("huaweiToken", "two");
        var invalid = new Document("firebaseToken", "f").append("huaweiToken", "h");
        when(mongo.findOne(any(Query.class), eq(Document.class), eq("users"))).thenReturn(
                new Document("_id", 42).append("devices", List.of(false, old, other)),
                new Document("_id", 42).append("devices", List.of(rotated, other)),
                new Document("_id", 42).append("devices", List.of(rotated, other)),
                new Document("_id", 42).append("devices", List.of(invalid)), null);
        when(mongo.updateFirst(any(Query.class), any(Update.class), eq("users")))
                .thenReturn(UpdateResult.acknowledged(0, 0L, null), UpdateResult.acknowledged(1, 1L, null));
        registry.remove("b", "phone", "one");
        verify(mongo).updateFirst(any(Query.class), any(Update.class), eq("users"));
        registry.remove("b", "", "hms:two");
        assertThatThrownBy(() -> registry.remove("b", "", "hms:h"))
                .isInstanceOf(org.springframework.dao.DataIntegrityViolationException.class);
        registry.remove("b", "phone", "");
        var update = ArgumentCaptor.forClass(Update.class);
        verify(mongo, times(2)).updateFirst(any(Query.class), update.capture(), eq("users"));
        assertThat(update.getAllValues().getFirst().getUpdateObject())
                .isEqualTo(new Document("$set", new Document("devices", List.of(other))));
        assertThat(update.getValue().getUpdateObject())
                .isEqualTo(new Document("$set", new Document("devices", List.of(rotated))));
    }

    @Test
    void deviceRepositoryConstructorSupportsMissingProfilesAndProviderQualifiedIds() {
        var registry = new AccountDeviceService<>(users);
        Users account = user("b");
        account.setDevices(null);
        when(users.findByUserId("b")).thenReturn(Optional.empty(), Optional.of(account));
        registry.register("b", "phone", "missing", null, true);
        registry.register("b", null, "two", "huawei-native", null);
        var installed = account.getDevices().getFirst();
        assertThat(installed.getDeviceId()).isEqualTo(java.util.UUID.nameUUIDFromBytes(
                "hms:two".getBytes(java.nio.charset.StandardCharsets.UTF_8)).toString());
        assertThat(installed.getNotificationsEnabled()).isTrue();
        account.getDevices().add(null);
        registry.register("b", "", "two", "huawei-native", true);
        registry.register("b", "other", "", null, null);
        registry.register("b", "third", "", null, null);
        registry.remove("b", "", "");
        assertThat(account.getDevices()).hasSize(3).doesNotContainNull();
        assertThat(account.getDevices().getLast().getPlatform()).isEmpty();
    }

    @Test
    void deviceAddressesRoundTripWithoutMixingProviderPrefixes() {
        var ios = PushDestination.fromAddress("ios:apple");
        assertThat(ios.toString()).isEqualTo("IOS");
        assertThat(ios.token()).isEqualTo("apple");
        assertThat(ios.address()).isEqualTo("ios:apple");
        assertThat(PushDestination.fromAddress("hms:h").address()).isEqualTo("hms:h");
        assertThat(PushDestination.fromAddress("f").address()).isEqualTo("f");
        assertThat(PushDestination.fromAddress(null).address()).isEmpty();
        assertThat(PushDestination.deliveryAddress("ios-native", "")).isEmpty();
    }

    @Test
    void lateRemovalAfterChangingStoreCannotClearTheNewRegistration() {
        var registry = new AccountDeviceService(users);
        Users account = user("account", device("phone", "same-token"));
        when(users.findByUserId("account")).thenReturn(Optional.of(account));
        registry.register("account", "phone", "same-token", "huawei-native", true);
        registry.remove("account", "phone", "same-token");
        assertThat(account.getDevices()).hasSize(1);
        assertThat(account.getDevices().getFirst().getHuaweiToken()).isEqualTo("same-token");
        registry.register("account", "phone", "rotated", "android-native", true);
        registry.remove("account", "phone", "hms:same-token");
        assertThat(account.getDevices().getFirst().getFirebaseToken()).isEqualTo("rotated");
        assertThat(account.getDevices().getFirst().getHuaweiToken()).isNull();
        registry.remove("account", "phone", "");
        assertThat(account.getDevices()).isEmpty();
    }

    private ArgumentCaptor<Update> cleanupRows(Document... rows) {
        when(mongo.getCollectionName(Users.class)).thenReturn("users");
        when(mongo.find(any(Query.class), eq(Document.class), eq("users"))).thenReturn(List.of(rows));
        var writes = ArgumentCaptor.forClass(Update.class);
        when(mongo.updateFirst(any(Query.class), writes.capture(), eq("users")))
                .thenReturn(UpdateResult.acknowledged(1, 1L, null));
        return writes;
    }

    private static Document installations(Users user) {
        List<Document> devices = user.getDevices().stream().map(d -> new Document("deviceId", d.getDeviceId())
                .append("firebaseToken", d.getFirebaseToken()).append("huaweiToken", d.getHuaweiToken())
                .append("platform", d.getPlatform())).toList();
        return new Document("_id", user.getUserId()).append("devices", devices);
    }

    private static List<Document> retained(ArgumentCaptor<Update> writes) {
        return writes.getValue().getUpdateObject().get("$set", Document.class).getList("devices", Document.class);
    }

    @Test
    void invalidAppleTokenCannotRemoveRotatedOrAndroidDevices() {
        var registry = new AccountDeviceService(users);
        Users account = user("account", device("play", "android"));
        when(users.findByUserId("account")).thenReturn(Optional.of(account));
        registry.register("account", "iphone", "before", "ios-native", true);
        registry.register("account", "iphone", "after", "ios-native", true);
        var writes = cleanupRows(installations(account));
        assertThat(service.removeInvalidPushTokens(List.of("account"), Set.of("ios:before")).removedTokens()).isZero();
        assertThat(service.removeInvalidPushTokens(List.of("account"), Set.of("ios:after")).removedTokens()).isOne();
        assertThat(retained(writes)).extracting(d -> d.getString("deviceId")).containsExactly("play");
    }

    @Test
    void storesRotatesAndCleansUpHuaweiIndependentlyOfFirebase() {
        var registry = new AccountDeviceService(users);
        Users account = user("account", device("play", "same-token"));
        when(users.findByUserId("account")).thenReturn(Optional.of(account));
        when(users.findByUserIdIn(List.of("account"))).thenReturn(List.of(account));
        registry.register("account", "other", "old", "huawei-native", true);
        registry.register("account", "other", "same-token", "huawei-native", true);
        assertThat(account.getDevices()).hasSize(2);
        var huawei = account.getDevices().getLast();
        assertThat(huawei.hasPushToken()).isTrue();
        assertThat(huawei.getHuaweiToken()).isEqualTo("same-token");
        assertThat(huawei.getFirebaseToken()).isNull();
        assertThat(service.recipients(List.of("account")).getFirst().devices().getLast().token()).isEqualTo("hms:same-token");
        var writes = cleanupRows(installations(account));
        assertThat(service.removeInvalidPushTokens(List.of("account"), Set.of("hms:old")).removedTokens()).isZero();
        assertThat(service.removeInvalidPushTokens(List.of("account"), Set.of("hms:same-token")).removedTokens()).isOne();
        assertThat(retained(writes)).singleElement().satisfies(d -> assertThat(d.getString("firebaseToken")).isEqualTo("same-token"));
        registry.register("account", "other", "same-token", "huawei-native", true);
        registry.remove("account", "other", "hms:same-token");
        assertThat(account.getDevices()).hasSize(1);
    }

    @Test
    void recipientSelectionSkipsMalformedDestinationsAndRequiresFiniteCoordinates() {
        var invalid = device("mixed", "f");
        invalid.setHuaweiToken("h");
        var ios = device(" d ", " valid ");
        ios.setPlatform(" ios-native ");
        var huawei = device(null, null);
        huawei.setHuaweiToken("two");
        huawei.setNotificationsEnabled(false);
        var valid = user("owner", invalid, ios, huawei);
        valid.getDevices().add(null);
        valid.setLocationCoordinates(new Users.LocationCoordinatesRecord(0.0, 1.0));
        var profiles = new ArrayList<Users>();
        profiles.add(valid);
        for (var point : List.of(
                new Users.LocationCoordinatesRecord(null, 1.0), new Users.LocationCoordinatesRecord(1.0, null),
                new Users.LocationCoordinatesRecord(Double.NaN, 1.0),
                new Users.LocationCoordinatesRecord(1.0, Double.POSITIVE_INFINITY))) {
            var profile = user("unlocated");
            profile.setLocationCoordinates(point);
            profiles.add(profile);
        }
        var absent = mock(Users.class);
        when(absent.getDevices()).thenReturn(null);
        profiles.add(absent);
        when(users.findByUserIdIn(List.of("owner", "unlocated"))).thenReturn(profiles);
        var result = service.recipients(List.of("owner", "unlocated"));
        assertThat(result.getFirst().hasDeliveryLocation()).isTrue();
        assertThat(result.getFirst().devices()).containsExactly(
                new com.raxim.myscoutee.domain.accounts.api.AccountNotifications.Device("d", "ios:valid", true),
                new com.raxim.myscoutee.domain.accounts.api.AccountNotifications.Device("", "hms:two", false));
        assertThat(result.subList(1, result.size())).allMatch(r -> !r.hasDeliveryLocation() && r.devices().isEmpty());
    }

    @Test
    void recipientRolesExcludeDeletedWorkspaceAndMissingIdentitiesAndSendersUseTheFirstImage() {
        Users owner = user("owner");
        owner.setOperator(true);
        owner.setName("Ada");
        owner.setEmail("owner@example.org");
        owner.setImages(List.of(" ", " a.jpg ", "other"));
        Users workspace = user("workspace");
        workspace.setWorkspaceGroupId("group");
        workspace.setImages(null);
        Users deleted = user("deleted");
        deleted.setStatus("D");
        var emails = List.of("owner@example.org");
        when(users.findByEmailIn(emails)).thenReturn(List.of(workspace, deleted, user(""), owner));
        var roles = service.roleRecipients(emails);
        assertThat(roles).singleElement().satisfies(role -> {
            assertThat(role.userId()).isEqualTo("owner");
            assertThat(role.operator()).isTrue();
        });
        when(users.findByUserIdIn(List.of("owner", "workspace"))).thenReturn(List.of(owner, workspace));
        var senders = service.senders(List.of("owner", "workspace"));
        assertThat(senders.getFirst().avatarUrl()).isEqualTo("a.jpg");
        assertThat(senders.getLast().avatarUrl()).isNull();
        when(users.findByUserId("owner")).thenReturn(Optional.of(owner));
        owner.setNotificationPreferences(new Users.UserNotificationPreferencesRecord(true));
        assertThat(service.notificationAccountId("owner")).isEqualTo("owner");
        assertThat(service.muted("owner")).isTrue();
    }

    @Test
    void recipientBatchReturnsDetachedValuesAndRetainsWorkspaceIdentity() {
        Users user = user("workspace-profile", device("phone", "token-before"));
        user.setAccountUserId("account");
        user.setWorkspaceGroupId("workspace");
        when(users.findByUserIdIn(List.of("workspace-profile"))).thenReturn(List.of(user));

        var result = service.recipients(List.of("workspace-profile")).getFirst();
        user.getDevices().getFirst().setFirebaseToken("token-after");
        user.getDevices().clear();

        assertThat(result.accountUserId()).isEqualTo("account");
        assertThat(result.workspaceGroupId()).isEqualTo("workspace");
        assertThat(result.devices().getFirst().token()).isEqualTo("token-before");
        assertThatThrownBy(() -> result.devices().clear()).isInstanceOf(UnsupportedOperationException.class);
        verify(users).findByUserIdIn(List.of("workspace-profile"));
        verifyNoMoreInteractions(users);
    }

    @Test
    void emptyBatchesAndZeroCounterChangesDoNotTouchPersistence() {
        assertThat(service.recipients(List.of())).isEmpty();
        assertThat(service.senders(List.of())).isEmpty();
        assertThat(service.roleRecipients(List.of())).isEmpty();
        assertThat(service.removeInvalidPushTokens(List.of("account"), Set.of()).removedTokens()).isZero();
        assertThat(service.removeInvalidPushTokens(List.of(), Set.of("old")).changedUsers()).isZero();
        service.incrementUnreadCounter("account", 0);
        verifyNoInteractions(users, mongo);
    }

    @Test
    void tokenRotationBeforeCleanupIsNotOverwrittenByTheDeliverySnapshot() {
        var old = new Document("firebaseToken", "old").append("platform", "ios-native");
        var rotated = new Document("firebaseToken", "new").append("platform", "ios-native");
        var rejected = new Document("huaweiToken", "invalid");
        var malformed = new Document("firebaseToken", "f").append("huaweiToken", "h");
        var first = new Document("_id", 1).append("devices", List.of(old));
        var second = new Document("_id", 2).append("devices", List.of(rejected, rotated, malformed, false));
        when(mongo.getCollectionName(Users.class)).thenReturn("users");
        when(mongo.find(any(Query.class), eq(Document.class), eq("users"))).thenReturn(List.of(first, second));
        when(mongo.findOne(any(Query.class), eq(Document.class), eq("users")))
                .thenReturn(new Document("_id", 1).append("devices", List.of(rotated)));
        when(mongo.updateFirst(any(Query.class), any(Update.class), eq("users")))
                .thenReturn(UpdateResult.acknowledged(0, 0L, null), UpdateResult.acknowledged(1, 1L, null));
        var result = service.removeInvalidPushTokens(List.of("first", "second"), Set.of("ios:old", "hms:invalid"));
        assertThat(result.removedTokens()).isOne();
        assertThat(result.changedUsers()).isOne();
        var match = ArgumentCaptor.forClass(Query.class);
        var change = ArgumentCaptor.forClass(Update.class);
        verify(mongo, times(2)).updateFirst(match.capture(), change.capture(), eq("users"));
        assertThat(match.getAllValues().getFirst().getQueryObject()).isEqualTo(first);
        assertThat(match.getValue().getQueryObject()).isEqualTo(second);
        assertThat(change.getValue().getUpdateObject()).isEqualTo(
                new Document("$set", new Document("devices", List.of(rotated, malformed, false))));
        verifyNoInteractions(users);
    }

    @Test
    void cleanupRemovesOnlyRejectedTokensFromTheRequestedAccountsInOneBatch() {
        Users current = user("account", device("old", " expired-token "), device("current", "current-token"));
        current.setName("Updated profile name");
        var writes = cleanupRows(installations(current), new Document("_id", 3));
        var result = service.removeInvalidPushTokens(List.of("account", "empty"), Set.of("expired-token"));
        assertThat(result.removedTokens()).isOne();
        assertThat(result.changedUsers()).isOne();
        assertThat(retained(writes)).extracting(d -> d.getString("firebaseToken")).containsExactly("current-token");
        assertThat(current.getName()).isEqualTo("Updated profile name");
        var query = ArgumentCaptor.forClass(Query.class);
        verify(mongo).find(query.capture(), eq(Document.class), eq("users"));
        assertThat(query.getValue().getQueryObject()).isEqualTo(
                new Document("userId", new Document("$in", List.of("account", "empty"))));
        assertThat(query.getValue().getFieldsObject()).isEqualTo(new Document("devices", 1));
        assertThat(writes.getAllValues()).hasSize(1);
        verifyNoInteractions(users);
    }

    @Test
    void muteAndCounterCommandsPreserveTheirExistingTargetedMongoUpdates() {
        service.setMuted("account", true);
        service.incrementUnreadCounter("account", -2);
        var query = ArgumentCaptor.forClass(Query.class);
        var update = ArgumentCaptor.forClass(Update.class);
        verify(mongo, times(2)).updateFirst(query.capture(), update.capture(), eq(Users.class));
        assertThat(query.getAllValues()).allSatisfy(q -> assertThat(q.getQueryObject()).containsEntry("userId", "account"));
        assertThat(update.getAllValues().get(0).getUpdateObject().get("$set", org.bson.Document.class))
                .containsEntry("notificationPreferences.muted", true);
        assertThat(update.getAllValues().get(1).getUpdateObject().get("$inc", org.bson.Document.class))
                .containsEntry("activities.notifications", -2);
        verifyNoInteractions(users);
    }

    @Test
    void inboxIdentityAndMuteDefaultRemainAccountOwned() {
        Users profile = user("workspace");
        profile.setAccountUserId("account");
        when(users.findByUserId("workspace")).thenReturn(Optional.of(profile));
        when(users.findByUserId("missing")).thenReturn(Optional.empty());
        assertThat(service.notificationAccountId("workspace")).isEqualTo("account");
        assertThat(service.notificationAccountId("missing")).isEqualTo("missing");
        assertThat(service.muted("missing")).isFalse();
    }

    private Users user(String id, Users.UserDeviceRecord... devices) {
        Users user = new Users();
        user.setUserId(id);
        user.setDevices(new ArrayList<>(List.of(devices)));
        return user;
    }

    private Users.UserDeviceRecord device(String id, String token) {
        var device = new Users.UserDeviceRecord();
        device.setDeviceId(id);
        device.setFirebaseToken(token);
        device.setNotificationsEnabled(true);
        return device;
    }
}
