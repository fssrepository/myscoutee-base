package com.raxim.myscoutee.domain.accounts.dto;

public record UserLocationEligibilityResponseDto(
        boolean eligible,
        String partitionKey,
        String message,
        boolean securityGateEnabled,
        boolean locationRequired) {
}
