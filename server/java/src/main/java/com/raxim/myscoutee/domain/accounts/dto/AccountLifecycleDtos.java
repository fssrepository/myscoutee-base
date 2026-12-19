package com.raxim.myscoutee.domain.accounts.dto;

public final class AccountLifecycleDtos {
    private AccountLifecycleDtos() {}

    public record FacebookDataDeletionResponseDto(
            String url,
            String confirmation_code) {
    }

    public record UserSubmitActionResponseDto(
            boolean submitted,
            String message) {
    }
}
