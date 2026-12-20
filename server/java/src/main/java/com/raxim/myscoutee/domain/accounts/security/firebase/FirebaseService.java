package com.raxim.myscoutee.domain.accounts.security.firebase;

import java.util.List;
import org.springframework.stereotype.Service;

import com.raxim.myscoutee.domain.accounts.document.UserProfile;
import com.raxim.myscoutee.domain.accounts.repository.AccountProfiles;
import com.raxim.myscoutee.domain.accounts.security.firebase.dto.FirebasePrincipal;
import com.raxim.myscoutee.domain.platform.api.AdministratorSettings;
import com.raxim.myscoutee.domain.platform.api.RuntimeConfiguration;

@Service
public class FirebaseService<P extends UserProfile> extends FirebaseAccounts<P> {
    private final AccountProfiles<P> profiles;

    public FirebaseService(
            RuntimeConfiguration config,
            AccountProfiles<P> usersRepository,
            AdministratorSettings appSettingsService) {
        super(config, usersRepository, appSettingsService);
        this.profiles = usersRepository;
    }

    @Override
    protected P newUserWithEmptyActivities() {
        P user = profiles.newProfile();
        user.setActivities(new UserProfile.UserActivitiesRecord(
                0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                new UserProfile.UserChatCountersRecord(0, 0, 0, 0, 0, 0),
                new UserProfile.UserEventCountersRecord(0, 0, 0, 0, 0, 0, 0),
                new UserProfile.UserAssetCountersRecord(0, 0, 0, 0),
                new UserProfile.UserFeedbackCountersRecord(0, 0, 0, 0),
                0, 0, 0));
        return user;
    }

    @Override
    protected FirebasePrincipal principal(
            String id, String email, List<String> authorities, P user, boolean emailVerified) {
        return new FirebasePrincipal(id, email, authorities, user, emailVerified);
    }
}
