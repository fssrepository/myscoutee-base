package com.raxim.myscoutee.domain.platform.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.util.List;
import java.util.Optional;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.dao.OptimisticLockingFailureException;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.ObjectMapper;
import com.raxim.myscoutee.common.config.mongo.MongoSessionMode;
import com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext;
import com.raxim.myscoutee.domain.platform.config.OperatorConfigurationProperties;
import com.raxim.myscoutee.domain.platform.document.DeploymentConfiguration;
import com.raxim.myscoutee.domain.platform.dto.EncryptedSecret;
import com.raxim.myscoutee.domain.platform.dto.OperatorConfigurationDtos.*;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.*;
import com.raxim.myscoutee.domain.platform.mapper.OperatorConfigurationMapper;
import com.raxim.myscoutee.domain.platform.repository.DeploymentConfigurationRepository;

/** Exercises the retained deployment flow with a genuinely payment-free document. */
@Tag("standard")
class OperatorConfigurationServiceTest {
    @Test
    void contactEmailPatternsPreserveExistingAddressAcceptance() {
        for (String field : List.of("PRIVACY_CONTACT_EMAIL_PATTERN")) {
            var pattern = (java.util.regex.Pattern) org.springframework.test.util.ReflectionTestUtils
                    .getField(OperatorConfigurationService.class, field);
            for (String email : List.of("owner@example.test", "o+tag@a.b.c", "owner@.a.b", "owner@a.b."))
                assertThat(pattern.matcher(email).matches()).as(email).isTrue();
            for (String email : List.of("owner@example", "@example.test", "owner@.a", "owner@a.",
                    "owner@@example.test", "owner name@example.test", "owner@example.test\n",
                    "owner@" + "a".repeat(100_000)))
                assertThat(pattern.matcher(email).matches()).as(field).isFalse();
        }
    }
    @TempDir Path directory;
    private DeploymentConfiguration configuration;
    private DeploymentConfigurationRepository repository;
    private AppSettingsService settings;
    private DeploymentConfigurationCrypto crypto;
    private OperatorFirebaseCapabilityClient firebase;
    private OperatorConfigurationService service;

    private static DeploymentConfiguration deployment() {
        var configuration = new DeploymentConfiguration();
        configuration.setId(DeploymentConfiguration.SINGLETON_ID);
        configuration.setVersion(0L);
        configuration.setSchemaVersion(DeploymentConfiguration.SCHEMA_VERSION);
        var branding = new DeploymentConfiguration.Branding();
        branding.setProductName("Templates");
        branding.setHomeLabel("Templates");
        branding.setLogoUrl("");
        branding.setRevision(0L);
        configuration.setBranding(branding);
        configuration.setSocialLinks(List.of());
        var privacy = new DeploymentConfiguration.PrivacyContact();
        privacy.setDataControllerName("");
        privacy.setPrivacyContactEmail("");
        configuration.setPrivacyContact(privacy);
        configuration.setIntegration(new DeploymentConfiguration.Integration());
        var firebaseConfig = new DeploymentConfiguration.Firebase();
        firebaseConfig.setProjectId("");
        configuration.setFirebase(firebaseConfig);
        return configuration;
    }

    @BeforeEach void setup() throws Exception {
        MongoSessionModeContext.clear();
        configuration = deployment();
        repository = mock(DeploymentConfigurationRepository.class);
        when(repository.findById(DeploymentConfiguration.SINGLETON_ID)).thenReturn(Optional.of(configuration));
        when(repository.save(any())).thenAnswer(call -> call.getArgument(0));
        settings = mock(AppSettingsService.class);
        when(settings.adminEmails()).thenReturn(List.of("admin@example.test"));
        when(settings.updateAdminEmails(any())).thenAnswer(call -> call.getArgument(0));
        var properties = new OperatorConfigurationProperties();
        var key = directory.resolve("deployment-master-key");
        Files.writeString(key, "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
        properties.setMasterKeyPath(key);
        crypto = new DeploymentConfigurationCrypto(properties);
        firebase = mock(OperatorFirebaseCapabilityClient.class);
        service = new OperatorConfigurationService(repository, settings,
                new OperatorConfigurationMapper(), crypto, Clock.systemUTC(), firebase);
    }

    @AfterEach void clearMode() { MongoSessionModeContext.clear(); }

    @Test void readsNativeConfigurationWithoutPaymentDataOrProviderQueries() {
        var result = service.configuration();
        assertThat(result.capability()).isEqualTo("AVAILABLE");
        assertThat(result.branding().productName()).isEqualTo("Templates");
        assertThat(new ObjectMapper().writeValueAsString(result)).doesNotContain("payment");
        verify(repository).findById(DeploymentConfiguration.SINGLETON_ID);
        verifyNoMoreInteractions(repository);
        verifyNoInteractions(firebase);
    }

    @Test void onlyAcceptsCanonicalVersionsInTheSupportedSchemaSeries() {
        for (String version : List.of("1.6.0", "1.6.1", "1.6.2", "1.6.10", "1.7.0", "1.10.0")) {
            configuration.setSchemaVersion(version);
            assertThat(service.configuration().capability()).as(version).isEqualTo("AVAILABLE");
        }
        for (String version : java.util.Arrays.asList(null, "", "1.5.2", "1.6.01", "1.6.3-invalid", "1.6.3+build", "2.0.0")) {
            configuration.setSchemaVersion(version);
            assertThatThrownBy(service::configuration).as(version)
                    .isInstanceOf(ResponseStatusException.class);
        }
    }

    private void assertUnavailable() {
        assertThatThrownBy(service::publicConfiguration).isInstanceOfSatisfying(
                ResponseStatusException.class,
                error -> assertThat(error.getStatusCode()).isEqualTo(HttpStatus.SERVICE_UNAVAILABLE));
    }

    @Test void publicDeploymentRequiresCompleteSeed() {
        List<java.util.function.Consumer<DeploymentConfiguration>> invalid = List.of(
                row -> row.setId("other"), row -> row.setVersion(null), row -> row.setSchemaVersion("1.6"),
                row -> row.setBranding(null), row -> row.setPrivacyContact(null), row -> row.setSocialLinks(null),
                row -> row.setIntegration(null), row -> row.setFirebase(null),
                row -> row.getFirebase().setProjectId(null), row -> row.getFirebase().setRevision(-1L),
                row -> row.getBranding().setProductName(""), row -> row.getBranding().setHomeLabel(" "),
                row -> row.getBranding().setLogoUrl(null), row -> row.getBranding().setRevision(null),
                row -> row.getBranding().setRevision(-1L), row -> row.getBranding().setLogoCharacterIndex(-2),
                row -> row.getBranding().setLogoCharacterIndex(9));
        for (var mutation : invalid) {
            var row = deployment();
            mutation.accept(row);
            when(repository.findById(DeploymentConfiguration.SINGLETON_ID)).thenReturn(Optional.of(row));
            assertUnavailable();
        }
        when(repository.findById(DeploymentConfiguration.SINGLETON_ID)).thenReturn(Optional.empty());
        assertUnavailable();
        verifyNoInteractions(settings, firebase);
    }

    @Test void publicDeploymentValidatesPrivacyContact() {
        var contact = configuration.getPrivacyContact();
        String email = "privacy@example.org";
        assertThat(service.publicConfiguration().privacyContact().configured()).isFalse();
        contact.setDataControllerName(null);
        contact.setPrivacyContactEmail(null);
        assertThat(service.publicConfiguration().privacyContact().configured()).isFalse();
        contact.setDataControllerName("🌍".repeat(160));
        contact.setPrivacyContactEmail(email);
        assertThat(service.publicConfiguration().privacyContact().configured()).isTrue();
        for (String[] pair : new String[][] {
                {"Example", ""}, {"", email}, {"Example", "PRIVACY@example.org"}, {"Example", "invalid"},
                {"Example ", email}, {"Example", " " + email}, {"A\nB", email}, {"Example", "a\nb@example.org"},
                {"x".repeat(161), email}, {"Example", "é".repeat(122) + "@example.org"}}) {
            contact.setDataControllerName(pair[0]);
            contact.setPrivacyContactEmail(pair[1]);
            assertUnavailable();
        }
    }

    @Test void publicDeploymentRejectsOversizeContactBeforeWriting() {
        var request = new OperatorConfigurationUpdateDto(List.of(),
                new PrivacyContactUpdateDto("Example", "é".repeat(122) + "@example.org"), List.of(),
                new BrandingUpdateDto("Templates", 0, ""), null, null);
        assertThatThrownBy(() -> service.update(request)).isInstanceOfSatisfying(
                ResponseStatusException.class,
                error -> assertThat(error.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST));
        verify(repository, never()).save(any());
        verify(settings, never()).updateAdminEmails(any());
    }

    private static DeploymentConfiguration.SocialLink link(String name, String url) {
        var link = new DeploymentConfiguration.SocialLink();
        link.setProvider(name);
        link.setLabel("Visit");
        link.setUrl(url);
        return link;
    }

    @Test void publicDeploymentValidatesSocialLinks() {
        var first = link("Site", "https://site.test");
        first.setLabel("🌍".repeat(80));
        configuration.setSocialLinks(List.of(first));
        var result = service.publicConfiguration().socialLinks().getFirst();
        assertThat(result.provider()).isEqualTo("site");
        assertThat(result.handle()).isNull();
        List<java.util.function.Consumer<DeploymentConfiguration.SocialLink>> invalid = List.of(
                row -> row.setProvider("site"), row -> row.setProvider("bad name"),
                row -> row.setUrl(first.getUrl()), row -> row.setUrl("http://other.test"),
                row -> row.setProvider(".site"), row -> row.setUrl("https://@other.test"),
                row -> row.setUrl("https://:password@other.test"), row -> row.setUrl("https://other.test\\page"),
                row -> row.setUrl("https://other.test/a b"), row -> row.setUrl("https://user@other.test"), row -> row.setUrl("https:///a"),
                row -> row.setUrl("%zz"), row -> row.setLabel(" "), row -> row.setIcon("embedded\nnewline"),
                row -> row.setHandle("x".repeat(81)));
        for (var mutation : invalid) {
            var other = link("other", "https://other.test");
            mutation.accept(other);
            configuration.setSocialLinks(List.of(first, other));
            assertUnavailable();
        }
    }

    @Test void publicDeploymentRequiresCurrentFirebaseTestsAndBothCredentials() {
        var secrets = mock(DeploymentConfigurationCrypto.class);
        service = new OperatorConfigurationService(repository, settings, new OperatorConfigurationMapper(), secrets,
                Clock.systemUTC(), firebase);
        MongoSessionModeContext.set(MongoSessionMode.DEMO);
        assertThat(service.publicFirebaseConfiguration()).isNull();
        verifyNoInteractions(repository);
        MongoSessionModeContext.clear();
        assertThat(service.publicFirebaseConfiguration()).isNull();
        var f = configuration.getFirebase();
        f.setRevision(1L);
        f.setProjectId("test");
        f.setActive(true);
        assertUnavailable();
        var client = new DeploymentConfiguration.FirebasePublicClient();
        client.setApiKey("test");
        client.setAuthDomain("test.invalid");
        client.setMessagingSenderId("id");
        client.setAppId("app");
        client.setVapidKey("key");
        f.setPublicClient(client);
        assertUnavailable();
        f.setAuthenticationCredentialEnvelope(new EncryptedSecret());
        assertUnavailable();
        f.setMessagingCredentialEnvelope(new EncryptedSecret());
        f.setAuthenticationTestedRevision(0L);
        assertUnavailable();
        f.setAuthenticationTestedRevision(1L);
        assertUnavailable();
        f.setMessagingTestedRevision(1L);
        assertThat(service.publicConfiguration().firebaseMessagingConfigured()).isTrue();
        verifyNoInteractions(secrets);
        assertThat(service.publicFirebaseConfiguration().projectId()).isEqualTo("test");
        verify(secrets).decrypt(OperatorConfigurationService.FIREBASE_AUTHENTICATION_PURPOSE,
                f.getAuthenticationCredentialEnvelope());
        verify(secrets).decrypt(OperatorConfigurationService.FIREBASE_MESSAGING_PURPOSE,
                f.getMessagingCredentialEnvelope());
        when(secrets.decrypt(OperatorConfigurationService.FIREBASE_MESSAGING_PURPOSE,
                f.getMessagingCredentialEnvelope())).thenThrow(new IllegalStateException("unavailable"));
        assertThatThrownBy(service::publicFirebaseConfiguration).isInstanceOfSatisfying(
                ResponseStatusException.class,
                error -> assertThat(error.getStatusCode()).isEqualTo(HttpStatus.SERVICE_UNAVAILABLE));
        verifyNoInteractions(firebase);
    }

    @Test void savesGenericSettingsAndPreservesOmittedFirebaseConfiguration() {
        configuration.setSchemaVersion("1.6.2");
        var originalFirebase = configuration.getFirebase();
        var result = service.update(update(null));
        assertThat(result.branding().productName()).isEqualTo("New project");
        assertThat(result.integration().publicBaseUrl()).isEqualTo("https://example.test/api/integrations/v1");
        assertThat(result.privacyContact().privacyContactEmail()).isEqualTo("privacy@example.test");
        assertThat(configuration.getFirebase()).isSameAs(originalFirebase);
        assertThat(configuration.getSchemaVersion()).isEqualTo("1.6.2");
        verify(repository).save(configuration);
        verifyNoInteractions(firebase);
    }

    @Test void acceptsTheNativeBundledLogosAndAllowsExplicitRemoval() {
        for (String logo : List.of("assets/logo/heart.webp", "assets/logo/heart.png", "")) {
            var result = service.update(new OperatorConfigurationUpdateDto(List.of("admin@example.test"),
                    new PrivacyContactUpdateDto("Example", "privacy@example.test"), List.of(),
                    new BrandingUpdateDto("Templates", 0, logo), new IntegrationUpdateDto(""), null));
            assertThat(result.branding().logoUrl()).isEqualTo(logo);
            assertThat(service.branding().logoUrl()).isEqualTo(logo);
        }
    }

    @Test void rejectsUnselectedBundledLogosAndExternalImages() {
        for (String logo : List.of("assets/logo/template.svg", "assets/logo/other.svg", "https://untrusted.invalid/logo.svg")) {
            assertThatThrownBy(() -> service.update(new OperatorConfigurationUpdateDto(List.of("admin@example.test"),
                    new PrivacyContactUpdateDto("Example", "privacy@example.test"), List.of(),
                    new BrandingUpdateDto("Templates", 0, logo), new IntegrationUpdateDto(""), null)))
                    .isInstanceOfSatisfying(ResponseStatusException.class,
                            error -> assertThat(error.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST));
        }
        verify(repository, never()).save(any());
    }

    @Test void encryptsCredentialsAndNeverReturnsTheirPlaintext() {
        var result = service.update(update(new FirebaseUpdateDto("project", "authentication-secret", "messaging-secret")));
        assertThat(crypto.decrypt(OperatorConfigurationService.FIREBASE_AUTHENTICATION_PURPOSE,
                configuration.getFirebase().getAuthenticationCredentialEnvelope())).isEqualTo("authentication-secret");
        var json = new ObjectMapper().writeValueAsString(result);
        assertThat(json).doesNotContain("authentication-secret", "messaging-secret", "ciphertext", "payment");
        assertThat(result.firebase().authenticationCredentialConfigured()).isTrue();
        assertThat(result.firebase().active()).isFalse();
        assertThatThrownBy(service::activateFirebase).isInstanceOfSatisfying(ResponseStatusException.class,
                error -> assertThat(error.getStatusCode()).isEqualTo(HttpStatus.CONFLICT));
    }

    @Test void demoCannotTestOrActivateLiveFirebase() {
        MongoSessionModeContext.set(MongoSessionMode.DEMO);
        service.setMessages(new org.springframework.context.support.StaticMessageSource());
        var result = service.test(new ConfigurationTestRequestDto(ConfigurationTestKind.FIREBASE_AUTHENTICATION));
        assertThat(result.success()).isFalse();
        assertThat(result.message()).isNull();
        assertThatThrownBy(service::activateFirebase).isInstanceOfSatisfying(ResponseStatusException.class,
                error -> assertThat(error.getStatusCode()).isEqualTo(HttpStatus.CONFLICT));
        verifyNoInteractions(repository, firebase);
    }

    @Test void failedWriteDoesNotUpdateSettings() {
        var failure = new org.springframework.dao.DataAccessResourceFailureException("write failed");
        when(repository.save(any())).thenThrow(failure);
        assertThatThrownBy(() -> service.update(update(null))).isSameAs(failure);
        verify(settings, never()).updateAdminEmails(any());
        verifyNoInteractions(firebase);
    }

    @Test void savesNormalizedAdminsOnlyAfterTheDeployment() {
        var request = new OperatorConfigurationUpdateDto(
                List.of("Admin@example.test", "admin@example.test"),
                new PrivacyContactUpdateDto("Example", "Privacy@example.test"), List.of(),
                new BrandingUpdateDto("New project", -1, "assets/logo/heart.webp"),
                new IntegrationUpdateDto("https://example.test/api/integrations/v1/"), null);
        var result = service.update(request);
        var writes = inOrder(repository, settings);
        writes.verify(repository).save(configuration);
        writes.verify(settings).updateAdminEmails(List.of("admin@example.test"));
        assertThat(result.adminEmails()).containsExactly("admin@example.test");
        assertThat(result.privacyContact().privacyContactEmail()).isEqualTo("privacy@example.test");
        assertThat(result.integration().publicBaseUrl()).isEqualTo("https://example.test/api/integrations/v1");
    }

    @Test void preservesConcurrentUpdateRejection() {
        when(repository.save(any())).thenThrow(new OptimisticLockingFailureException("changed"));
        assertThatThrownBy(() -> service.update(update(null))).isInstanceOfSatisfying(ResponseStatusException.class,
                error -> assertThat(error.getStatusCode()).isEqualTo(HttpStatus.CONFLICT));
        verify(settings, never()).updateAdminEmails(any());
    }

    private OperatorConfigurationUpdateDto update(FirebaseUpdateDto firebaseUpdate) {
        return new OperatorConfigurationUpdateDto(List.of("admin@example.test"),
                new PrivacyContactUpdateDto("Example", "PRIVACY@example.test"), List.of(),
                new BrandingUpdateDto("New project", -1, ""),
                new IntegrationUpdateDto("https://example.test/api/integrations/v1"), firebaseUpdate);
    }
}
