package com.raxim.myscoutee.domain.localization.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.stream.Stream;

import org.junit.jupiter.api.Test;

import com.raxim.myscoutee.domain.localization.document.I18nBundle;
import com.raxim.myscoutee.domain.localization.document.I18nMessage;
import com.raxim.myscoutee.domain.localization.dto.I18nBundleResponseDto;
import com.raxim.myscoutee.domain.localization.repository.I18nBundleRepository;
import com.raxim.myscoutee.domain.localization.repository.I18nMessageRepository;

@org.junit.jupiter.api.Tag("standard")
class I18nServiceTest {
    @Test
    void returnsTheMongoBackedEnglishBundle() {
        I18nMessageRepository messageRepository =
                org.mockito.Mockito.mock(I18nMessageRepository.class);
        I18nBundleRepository bundleRepository =
                org.mockito.Mockito.mock(I18nBundleRepository.class);
        I18nBundle bundle = bundle("en", "2026.07.29.en.46");
        I18nMessage title = message(
                "en",
                "add.myscoutee.to.your.home.screen",
                "Add {productName} to your home screen");
        I18nMessage description = message(
                "en",
                "install.prompt.description",
                "Install {productName} for quick access from your home screen.");
        when(bundleRepository.findAll()).thenReturn(List.of(bundle));
        var closed = new AtomicBoolean();
        when(messageRepository.streamCatalog()).thenAnswer(ignored ->
                Stream.of(title, description).onClose(() -> closed.set(true)));

        I18nService service = new I18nService(messageRepository, bundleRepository);

        I18nBundleResponseDto response =
                service.getBundle("en", "en-US", null);
        assertThat(closed).isTrue();
        I18nBundleResponseDto cachedResponse =
                service.getBundle("en", "en-US", null);

        assertThat(response.lang()).isEqualTo("en");
        assertThat(response.version()).isEqualTo("2026.07.29.en.46");
        assertThat(response.data())
                .containsEntry(
                        "add.myscoutee.to.your.home.screen",
                        "Add {productName} to your home screen");
        assertThat(response.data())
                .containsEntry(
                        "install.prompt.description",
                        "Install {productName} for quick access from your home screen.");
        assertThat(cachedResponse).isEqualTo(response);
        verify(bundleRepository).findAll();
        verify(messageRepository).streamCatalog();
    }

    @Test
    void returnsTheMongoBackedHungarianInstallPromptBundle() {
        I18nMessageRepository messageRepository =
                org.mockito.Mockito.mock(I18nMessageRepository.class);
        I18nBundleRepository bundleRepository =
                org.mockito.Mockito.mock(I18nBundleRepository.class);
        I18nBundle englishBundle = bundle("en", "2026.07.29.en.46");
        I18nBundle hungarianBundle = bundle("hu", "2026.07.29.hu.46");
        I18nMessage title = message(
                "hu",
                "add.myscoutee.to.your.home.screen",
                "{productName} hozzáadása a kezdőképernyőhöz");
        I18nMessage description = message(
                "hu",
                "install.prompt.description",
                "{productName} telepítésével gyorsan elérheted az alkalmazást a kezdőképernyőről.");
        when(bundleRepository.findAll()).thenReturn(List.of(englishBundle, hungarianBundle));
        when(messageRepository.streamCatalog()).thenAnswer(ignored -> Stream.of(title, description));

        I18nBundleResponseDto response =
                new I18nService(messageRepository, bundleRepository)
                        .getBundle("hu", "hu-HU,en-US", null);

        assertThat(response.lang()).isEqualTo("hu");
        assertThat(response.version()).isEqualTo("2026.07.29.hu.46");
        assertThat(response.data())
                .containsEntry(
                        "add.myscoutee.to.your.home.screen",
                        "{productName} hozzáadása a kezdőképernyőhöz")
                .containsEntry(
                        "install.prompt.description",
                        "{productName} telepítésével gyorsan elérheted az alkalmazást a kezdőképernyőről.");
        verify(messageRepository).streamCatalog();
    }

    @Test
    void omitsPayloadWhenTheCompleteCatalogVersionMatches() {
        I18nMessageRepository messageRepository =
                org.mockito.Mockito.mock(I18nMessageRepository.class);
        I18nBundleRepository bundleRepository =
                org.mockito.Mockito.mock(I18nBundleRepository.class);
        I18nBundle bundle = bundle("en", "2026.07.29.en.46");
        when(bundleRepository.findAll()).thenReturn(List.of(bundle));
        when(messageRepository.streamCatalog()).thenAnswer(ignored -> Stream.of());

        I18nBundleResponseDto response =
                new I18nService(messageRepository, bundleRepository)
                        .getBundle(
                                "en",
                                "en-US",
                                "2026.07.29.en.46");

        assertThat(response.lang()).isEqualTo("en");
        assertThat(response.version()).isEqualTo("2026.07.29.en.46");
        assertThat(response.data()).isNull();
        verify(messageRepository).streamCatalog();
    }

    @Test
    void differentVersionComponentsWithTheSameFinalNumberStillReturnPayload() {
        var messages = org.mockito.Mockito.mock(I18nMessageRepository.class);
        var bundles = org.mockito.Mockito.mock(I18nBundleRepository.class);
        when(bundles.findAll()).thenReturn(List.of(bundle("en", "2026.10.21.4")));
        when(messages.streamCatalog()).thenAnswer(ignored -> Stream.of(message("en", "greeting", "Hello")));
        var service = new I18nService(messages, bundles);
        for (String client : List.of("2026.10.20.4", "2026.9.21.4", "2025.10.21.4", "4")) {
            assertThat(service.getBundle("en", null, client).data()).containsEntry("greeting", "Hello");
        }
        assertThat(service.getBundle("en", null, null).data()).containsEntry("greeting", "Hello");
        assertThat(service.getBundle("en", null, "2026.10.21.4").data()).isNull();
        verify(messages).streamCatalog();
    }

    @Test
    void aPublishedVersionAdvanceTransfersEditsAndDeletedKeys() {
        var messages = org.mockito.Mockito.mock(I18nMessageRepository.class);
        var bundles = org.mockito.Mockito.mock(I18nBundleRepository.class);
        when(bundles.findAll()).thenReturn(List.of(bundle("en", "2026.10.21.4")));
        when(messages.streamCatalog()).thenAnswer(ignored -> Stream.of(message("en", "greeting", "Before"), message("en", "deleted", "Old")));
        var service = new I18nService(messages, bundles);
        assertThat(service.getBundle("en", null, "2026.10.21.3").data()).containsKey("deleted");
        when(bundles.findAll()).thenReturn(List.of(bundle("en", "2026.10.21.5")));
        when(messages.streamCatalog()).thenAnswer(ignored -> Stream.of(message("en", "greeting", "After")));
        service.refreshCache();
        var updated = service.getBundle("en", null, "2026.10.21.4");
        assertThat(updated.version()).isEqualTo("2026.10.21.5");
        assertThat(updated.data()).containsEntry("greeting", "After").doesNotContainKey("deleted");
        assertThat(service.getBundle("en", null, updated.version()).data()).isNull();
    }

    @Test
    void periodicRefreshReloadsMessagesOnlyWhenTheBundleVersionChanges() {
        I18nMessageRepository messageRepository =
                org.mockito.Mockito.mock(I18nMessageRepository.class);
        I18nBundleRepository bundleRepository =
                org.mockito.Mockito.mock(I18nBundleRepository.class);
        AtomicReference<String> version = new AtomicReference<>("v1");
        AtomicReference<String> value = new AtomicReference<>("Before");
        when(bundleRepository.findAll()).thenAnswer(ignored -> List.of(bundle("en", version.get())));
        when(messageRepository.streamCatalog()).thenAnswer(ignored -> Stream.of(message("en", "key", value.get())));
        I18nService service = new I18nService(messageRepository, bundleRepository);

        assertThat(service.getBundle("en", null, null).data()).containsEntry("key", "Before");

        service.refreshCache();

        assertThat(service.getBundle("en", null, null).data()).containsEntry("key", "Before");
        verify(messageRepository, times(3)).streamCatalog();

        version.set("v2");
        value.set("After");
        service.refreshCache();

        I18nBundleResponseDto refreshed = service.getBundle("en", null, "v1");
        assertThat(refreshed.version()).isEqualTo("v2");
        assertThat(refreshed.data()).containsEntry("key", "After");
        verify(messageRepository, times(5)).streamCatalog();
    }

    @Test
    void cacheRefreshStillObservesMessageEditsAndDeletesIndependentlyOfClientRevalidation() {
        var messages = org.mockito.Mockito.mock(I18nMessageRepository.class);
        var bundles = org.mockito.Mockito.mock(I18nBundleRepository.class);
        when(bundles.findAll()).thenReturn(List.of(bundle("en", "v1")));
        when(messages.streamCatalog()).thenAnswer(ignored -> Stream.of(message("en", "key", "Before")));
        var service = new I18nService(messages, bundles);
        assertThat(service.getBundle("en", null, null).data()).containsEntry("key", "Before");
        when(messages.streamCatalog()).thenAnswer(ignored -> Stream.of(message("en", "key", "After")));
        service.refreshCache();
        assertThat(service.getBundle("en", null, null).data()).containsEntry("key", "After");
        when(messages.streamCatalog()).thenAnswer(ignored -> Stream.of());
        service.refreshCache();
        assertThat(service.getBundle("en", null, null).data()).doesNotContainKey("key");
    }

    private static I18nBundle bundle(String lang, String version) {
        I18nBundle bundle = new I18nBundle();
        bundle.setLang(lang);
        bundle.setVersion(version);
        return bundle;
    }

    private static I18nMessage message(
            String lang,
            String key,
            String value) {
        I18nMessage message = new I18nMessage();
        message.setLang(lang);
        message.setKey(key);
        message.setValue(value);
        return message;
    }
}
