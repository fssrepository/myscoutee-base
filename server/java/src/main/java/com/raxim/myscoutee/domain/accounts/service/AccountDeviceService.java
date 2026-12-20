package com.raxim.myscoutee.domain.accounts.service;
import com.raxim.myscoutee.domain.accounts.api.PushDestination;
import java.util.*;
import java.time.Instant;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;
import com.raxim.myscoutee.domain.accounts.api.AccountDevices;
import com.raxim.myscoutee.domain.accounts.document.UserProfile;
import com.raxim.myscoutee.domain.accounts.repository.AccountProfiles;
@Service
public class AccountDeviceService<P extends UserProfile> implements AccountDevices {
    private final AccountProfiles<P> usersRepository;
    public AccountDeviceService(AccountProfiles<P> users) { usersRepository = users; }
    public void register(String userId, String deviceId, String token, String platform, Boolean enabled) {
        boolean huawei = PushDestination.HUAWEI_PLATFORM.equals(platform);
        PushDestination destination = huawei ? PushDestination.of(null, token) : PushDestination.of(token, null);
        String address = destination.address();
        P user = usersRepository.findByUserId(userId).orElse(null);
        if (user == null) {
            return;
        }

        String nowIso = Instant.now().toString();
        List<UserProfile.UserDeviceRecord> devices = new ArrayList<>(user.getDevices() == null ? List.of() : user.getDevices());
        UserProfile.UserDeviceRecord target = null;
        for (UserProfile.UserDeviceRecord device : devices) {
            if (device == null) {
                continue;
            }
            if (StringUtils.hasText(deviceId) && deviceId.equals(normalizeId(device.getDeviceId()))) {
                target = device;
                break;
            }
            if (StringUtils.hasText(address) && address.equals(device.pushAddress())) {
                target = device;
                break;
            }
        }
        if (target == null) {
            target = new UserProfile.UserDeviceRecord();
            devices.add(target);
        }
        target.setDeviceId(StringUtils.hasText(deviceId) ? deviceId : stableDeviceId(address));
        target.setPlatform(normalizeText(platform));
        target.setFirebaseToken(huawei ? null : destination.token());
        target.setHuaweiToken(huawei ? destination.token() : null);
        target.setNotificationsEnabled(enabled == null ? Boolean.TRUE : enabled);
        target.setLastRegisteredAtIso(nowIso);
        target.setLastSeenAtIso(nowIso);
        user.setDevices(devices);
        usersRepository.save(user);
    }
    public void remove(String userId, String deviceId, String address) {
        P user = usersRepository.findByUserId(userId).orElse(null);
        if (user == null || user.getDevices() == null || user.getDevices().isEmpty()) {
            return;
        }

        List<UserProfile.UserDeviceRecord> retained = user.getDevices().stream()
                .filter(Objects::nonNull)
                .filter(device -> !matchesDevice(device, deviceId, address))
                .toList();
        if (retained.size() == user.getDevices().size()) {
            return;
        }
        user.setDevices(new ArrayList<>(retained));
        usersRepository.save(user);
    }
    private boolean matchesDevice(UserProfile.UserDeviceRecord device, String deviceId, String address) {
        if (device == null) {
            return false;
        }
        // An old token may be removed after the same installation changed provider or rotated its token.
        if (StringUtils.hasText(deviceId) && !deviceId.equals(normalizeId(device.getDeviceId()))) return false;
        return StringUtils.hasText(address) ? address.equals(device.pushAddress()) : StringUtils.hasText(deviceId);
    }
    private String stableDeviceId(String address) {
        return UUID.nameUUIDFromBytes(normalizeText(address).getBytes()).toString();
    }
    private String normalizeId(String value) { return value == null ? "" : value.trim(); }
    private String normalizeText(String value) { return value == null ? "" : value.trim(); }
}
