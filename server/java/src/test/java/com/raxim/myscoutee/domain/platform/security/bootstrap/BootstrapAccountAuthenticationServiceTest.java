package com.raxim.myscoutee.domain.platform.security.bootstrap;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import com.raxim.myscoutee.domain.accounts.api.BootstrapAccounts;
import com.raxim.myscoutee.domain.platform.config.ConfigProperties;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import org.junit.jupiter.api.*;
import org.springframework.security.core.userdetails.User;
import org.springframework.web.server.ResponseStatusException;
@Tag("standard")
class BootstrapAccountAuthenticationServiceTest {
    static final String EMAIL = "operator-0123456789abcdef01234567@deployment.invalid";
    ConfigProperties config = new ConfigProperties();
    BootstrapAccounts accounts = mock(BootstrapAccounts.class);
    @BeforeEach void configure() throws Exception {
        config.setOperatorUser(EMAIL); config.setOperatorBootstrapEmail(EMAIL);
        config.setOperatorBootstrapPasswordSha256(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest("secret".getBytes(StandardCharsets.UTF_8))));
        when(accounts.loadOrCreateBootstrapOperator(EMAIL)).thenReturn(User.withUsername(EMAIL).password("").authorities("U", "O").build());
    }
    @Test void returnsTheProvisionedAccountWithoutIssuingASpecialSession() {
        var auth = new BootstrapAccountAuthenticationService(config, accounts);
        assertThat(auth.authenticate(EMAIL, "secret").getUsername()).isEqualTo(EMAIL);
        verify(accounts).loadOrCreateBootstrapOperator(EMAIL);
    }
    @Test void unrelatedEmailDoesNotSelectTheProvisionedAccount() {
        assertThatThrownBy(() -> new BootstrapAccountAuthenticationService(config, accounts).authenticate("other@example.test", "secret"))
                .isInstanceOfSatisfying(ResponseStatusException.class, e -> assertThat(e.getStatusCode().value()).isEqualTo(404));
        verifyNoInteractions(accounts);
    }
    @Test void rejectedPasswordsAreThrottledAndWindowExpires() {
        var now = new java.util.concurrent.atomic.AtomicReference<>(java.time.Instant.parse("2026-10-24T00:00:00Z"));
        var clock = mock(java.time.Clock.class); when(clock.instant()).thenAnswer(call -> now.get());
        var auth = new BootstrapAccountAuthenticationService(config, accounts, clock);
        for (int i=0; i<5; i++) assertThatThrownBy(() -> auth.authenticate(EMAIL, "wrong"))
                .isInstanceOfSatisfying(ResponseStatusException.class, e -> assertThat(e.getStatusCode().value()).isEqualTo(401));
        assertThatThrownBy(() -> auth.authenticate(EMAIL, "secret"))
                .isInstanceOfSatisfying(ResponseStatusException.class, e -> assertThat(e.getStatusCode().value()).isEqualTo(429));
        verifyNoInteractions(accounts);
        now.set(now.get().plusSeconds(60)); assertThat(auth.authenticate(EMAIL,"secret")).isNotNull();
    }
    private static void rejected(int status, Runnable action) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ResponseStatusException.class,
                e -> assertThat(e.getStatusCode().value()).isEqualTo(status));
    }

    @Test void rejectsIncompleteSettingsBeforeLookingUpAccounts() {
        var auth = new BootstrapAccountAuthenticationService(config, accounts);
        rejected(404, () -> auth.authenticate(null, "secret"));
        for (String password : new String[]{null, "   ", "😀".repeat(257)}) {
            rejected(401, () -> auth.authenticate(EMAIL, password));
        }
        config.setOperatorUser("other@example.test");
        rejected(404, () -> auth.authenticate(EMAIL, "secret"));
        config.setOperatorBootstrapEmail("other@example.test");
        rejected(404, () -> auth.authenticate("other@example.test", "secret"));
        config.setOperatorBootstrapEmail(EMAIL);
        config.setOperatorUser(EMAIL);
        for (String digest : new String[]{null, "short", "A".repeat(64)}) {
            config.setOperatorBootstrapPasswordSha256(digest);
            rejected(404, () -> auth.authenticate(EMAIL, "secret"));
        }
        verifyNoInteractions(accounts);
    }

    @Test void backwardClockAndCredentialChangesStartANewWindow() throws Exception {
        var clock = mock(java.time.Clock.class);
        var now = java.time.Instant.parse("2026-10-24T00:00:00Z");
        when(clock.instant()).thenReturn(now);
        var auth = new BootstrapAccountAuthenticationService(config, accounts, clock);
        for (int i = 0; i < 5; i++) rejected(401, () -> auth.authenticate(EMAIL, "wrong"));
        when(clock.instant()).thenReturn(now.plusMillis(59999));
        rejected(429, () -> auth.authenticate(EMAIL, "secret"));
        when(clock.instant()).thenReturn(now.minusSeconds(1));
        for (int i = 0; i < 5; i++) rejected(401, () -> auth.authenticate(EMAIL, "wrong"));
        String replacement = "😀".repeat(256);
        config.setOperatorBootstrapPasswordSha256(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(replacement.getBytes(StandardCharsets.UTF_8))));
        assertThat(auth.authenticate(" " + EMAIL.toUpperCase(java.util.Locale.ROOT), replacement).getUsername()).isEqualTo(EMAIL);
    }

    @Test void disabledLockedAndMissingAccountsCannotSignIn() {
        var auth = new BootstrapAccountAuthenticationService(config, accounts);
        var disabled = User.withUsername(EMAIL).password("").authorities("O").disabled(true).build();
        var locked = User.withUsername(EMAIL).password("").authorities("O").accountLocked(true).build();
        when(accounts.loadOrCreateBootstrapOperator(EMAIL)).thenReturn(null, disabled, locked);
        for (int i = 0; i < 3; i++) rejected(401, () -> auth.authenticate(EMAIL, "secret"));
    }

    @Test void firstForwardedProtocolDeterminesWhetherTheTransportIsSecure() {
        var request = mock(jakarta.servlet.http.HttpServletRequest.class);
        assertThat(PasswordLoginTransportSecurity.isAllowed(null, null)).isFalse();
        assertThat(PasswordLoginTransportSecurity.isAllowed(request, config)).isFalse();
        when(request.getHeader("X-Forwarded-Proto")).thenReturn("http, https", " HTTPS , http");
        assertThat(PasswordLoginTransportSecurity.isAllowed(request, config)).isFalse();
        assertThat(PasswordLoginTransportSecurity.isAllowed(request, config)).isTrue();
        when(request.isSecure()).thenReturn(true);
        assertThat(PasswordLoginTransportSecurity.isAllowed(request, config)).isTrue();
        config.setOperatorBootstrapAllowInsecure(true);
        assertThat(PasswordLoginTransportSecurity.isAllowed(null, config)).isTrue();
    }
}
