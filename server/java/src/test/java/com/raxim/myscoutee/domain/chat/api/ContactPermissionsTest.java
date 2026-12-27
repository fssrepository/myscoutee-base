package com.raxim.myscoutee.domain.chat.api;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

class ContactPermissionsTest {
    // Match Go TestPairIDMatchesJavaCodeUnitOrderAndLength, including UTF-16 ordering.
    @ParameterizedTest
    @CsvSource({
        "sender,viewer,6:senderviewer",
        "a,bc,1:abc",
        "ab,c,2:abc",
        "Éva,Őrs,3:ÉvaŐrs",
        "😀,\uE000,2:😀\uE000",
        "a😀,b,3:a😀b"
    })
    void canonicalPairIsOrderIndependentAndLengthPrefixed(String a, String b, String key) {
        assertThat(ContactPermissions.canonicalPairId(a, b)).isEqualTo(key);
        assertThat(ContactPermissions.canonicalPairId(b, a)).isEqualTo(key);
    }
}
