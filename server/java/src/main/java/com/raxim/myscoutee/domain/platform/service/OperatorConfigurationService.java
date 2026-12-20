package com.raxim.myscoutee.domain.platform.service;

import com.raxim.myscoutee.domain.platform.mapper.OperatorConfigurationMapper;
import com.raxim.myscoutee.domain.platform.service.DeploymentConfigurationCrypto;
import com.raxim.myscoutee.domain.platform.service.DeploymentFirebaseRuntime;
import com.raxim.myscoutee.domain.platform.service.OperatorFirebaseCapabilityClient;
import java.time.Clock;
import java.util.List;
import java.util.Objects;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.cache.annotation.CacheEvict;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;
import org.springframework.web.server.ResponseStatusException;
import com.raxim.myscoutee.common.config.mongo.MongoSessionMode;
import com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext;
import com.raxim.myscoutee.domain.platform.document.DeploymentConfiguration;
import com.raxim.myscoutee.domain.platform.dto.OperatorConfigurationDtos.DeploymentPublicConfigurationDto;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.DeploymentSocialLinkDto;
import com.raxim.myscoutee.domain.platform.dto.OperatorConfigurationDtos.OperatorConfigurationDto;
import com.raxim.myscoutee.domain.platform.dto.OperatorConfigurationDtos.OperatorConfigurationUpdateDto;
import com.raxim.myscoutee.domain.platform.repository.DeploymentConfigurationRepository;
import com.raxim.myscoutee.domain.platform.service.AppSettingsService;

@Service
public class OperatorConfigurationService
        extends DeploymentOperations<DeploymentConfiguration, OperatorConfigurationMapper, DeploymentConfigurationCrypto>
        implements com.raxim.myscoutee.domain.platform.api.DeploymentConfigurationManagement<
                DeploymentPublicConfigurationDto, OperatorConfigurationDto, OperatorConfigurationUpdateDto> {
    private final AppSettingsService appSettingsService;
    @Autowired
    public OperatorConfigurationService(
            DeploymentConfigurationRepository repository,
            AppSettingsService appSettingsService,
            OperatorConfigurationMapper mapper,
            DeploymentConfigurationCrypto crypto,
            OperatorFirebaseCapabilityClient firebaseCapabilityClient,
            DeploymentFirebaseRuntime firebaseRuntime) {
        this(
                repository,
                appSettingsService,
                mapper,
                crypto,
                Clock.systemUTC(),
                firebaseCapabilityClient,
                firebaseRuntime);
    }

    OperatorConfigurationService(
            DeploymentConfigurationRepository repository,
            AppSettingsService appSettingsService,
            OperatorConfigurationMapper mapper,
            DeploymentConfigurationCrypto crypto,
            Clock clock) {
        this(
                repository,
                appSettingsService,
                mapper,
                crypto,
                clock,
                unavailableFirebaseCapabilityClient(),
                null);
    }

    OperatorConfigurationService(
            DeploymentConfigurationRepository repository,
            AppSettingsService appSettingsService,
            OperatorConfigurationMapper mapper,
            DeploymentConfigurationCrypto crypto,
            Clock clock,
            OperatorFirebaseCapabilityClient firebaseCapabilityClient) {
        this(
                repository,
                appSettingsService,
                mapper,
                crypto,
                clock,
                firebaseCapabilityClient,
                null);
    }

    OperatorConfigurationService(
            DeploymentConfigurationRepository repository,
            AppSettingsService appSettingsService,
            OperatorConfigurationMapper mapper,
            DeploymentConfigurationCrypto crypto,
            Clock clock,
            OperatorFirebaseCapabilityClient firebaseCapabilityClient,
            DeploymentFirebaseRuntime firebaseRuntime) {
        super(repository, mapper, crypto, clock, firebaseCapabilityClient, firebaseRuntime);
        this.appSettingsService = Objects.requireNonNull(appSettingsService);
    }

    public DeploymentPublicConfigurationDto publicConfiguration() {
        MongoSessionMode mode = MongoSessionModeContext.currentMode();
        synchronized (modeLocks.get(mode)) {
            return mapper.toPublicConfiguration(loadPersisted());
        }
    }

    public OperatorConfigurationDto configuration() {
        MongoSessionMode mode = MongoSessionModeContext.currentMode();
        synchronized (modeLocks.get(mode)) {
            DeploymentConfiguration configuration = loadPersisted();
            return mapper.toOperatorConfiguration(
                    configuration,
                    appSettingsService.adminEmails(),
                    crypto.unavailableReason(configuration));
        }
    }

    @CacheEvict(value = "deployment_integration", allEntries = true)
    public OperatorConfigurationDto update(OperatorConfigurationUpdateDto request) {
        MongoSessionMode mode = MongoSessionModeContext.currentMode();
        synchronized (modeLocks.get(mode)) {
            if (request == null || request.branding() == null) {
                throw badRequest("Branding configuration is required.");
            }
            List<String> adminEmails = normalizeAdminEmails(
                    request.adminEmails());
            List<DeploymentSocialLinkDto> socialLinks =
                    normalizeSocialLinks(request.socialLinks());
            DeploymentConfiguration configuration = loadPersisted();
            String cryptoGap = crypto.unavailableReason(configuration);
            if (StringUtils.hasText(cryptoGap)) {
                throw new ResponseStatusException(
                        HttpStatus.SERVICE_UNAVAILABLE,
                        cryptoGap);
            }
            applyBranding(configuration, request.branding());
            applyPrivacyContact(configuration, request.privacyContact());
            applySocialLinks(configuration, socialLinks);
            applyIntegration(configuration, request.integration());
            applyFirebase(configuration, request.firebase());
            configuration.setSchemaVersion(DeploymentConfiguration.SCHEMA_VERSION);
            configuration.setUpdatedAt(clock.instant().toString());
            DeploymentConfiguration saved = saveUpdate(configuration);
            refreshFirebaseRuntime();
            List<String> savedAdminEmails =
                    appSettingsService.updateAdminEmails(adminEmails);
            return mapper.toOperatorConfiguration(
                    saved,
                    savedAdminEmails,
                    null);
        }
    }

    public OperatorConfigurationDto activateFirebase() {
        MongoSessionMode mode = MongoSessionModeContext.currentMode();
        synchronized (modeLocks.get(mode)) {
            if (mode == MongoSessionMode.DEMO) {
                throw new ResponseStatusException(
                        HttpStatus.CONFLICT,
                        "Live Firebase activation is unavailable in Explore/demo mode.");
            }
            DeploymentConfiguration configuration = loadPersisted();
            String cryptoGap = crypto.unavailableReason(configuration);
            if (StringUtils.hasText(cryptoGap)) {
                throw new ResponseStatusException(
                        HttpStatus.SERVICE_UNAVAILABLE,
                        cryptoGap);
            }
            DeploymentConfiguration.Firebase firebase =
                    configuration.getFirebase();
            long revision = firebaseRevision(firebase);
            if (!completePublicFirebaseConfiguration(firebase)
                    || firebase.getAuthenticationCredentialEnvelope() == null
                    || firebase.getMessagingCredentialEnvelope() == null
                    || !Long.valueOf(revision).equals(
                            firebase.getAuthenticationTestedRevision())
                    || !Long.valueOf(revision).equals(
                            firebase.getMessagingTestedRevision())) {
                throw new ResponseStatusException(
                        HttpStatus.CONFLICT,
                        "Save the complete Firebase client configuration and "
                                + "successfully test authentication and messaging "
                                + "before activation.");
            }
            firebase.setActive(true);
            firebase.setActivatedAt(clock.instant().toString());
            configuration.setUpdatedAt(clock.instant().toString());
            DeploymentConfiguration saved = saveUpdate(configuration);
            refreshFirebaseRuntime();
            return mapper.toOperatorConfiguration(
                    saved,
                    appSettingsService.adminEmails(),
                    null);
        }
    }

}
