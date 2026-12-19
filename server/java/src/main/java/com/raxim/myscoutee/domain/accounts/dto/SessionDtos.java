package com.raxim.myscoutee.domain.accounts.dto;

import com.fasterxml.jackson.annotation.JsonProperty;
import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;

public final class SessionDtos {
    private SessionDtos() {}

    public record UserSessionLoginRequestDto(
            @NotBlank @Size(max = 128) String attemptId,
            @Size(max = 32) String provider,
            @Email @Size(max = 254) String email,
            @JsonProperty(access = JsonProperty.Access.WRITE_ONLY)
            @Size(max = 512) String password) {
    }

    public record AppSessionProfileDto(String id, String name, String email, String initials, String imageUrl) {}

    public record AppSessionDto(String sessionId, String accessToken, String expiresAt, AppSessionProfileDto profile) {}

    public record UserSessionLoginResponseDto(
            boolean accepted,
            boolean existingSession,
            String outcome,
            Integer activeSessionCount,
            Integer maxActiveSessions,
            String message,
            AppSessionDto session) {
    }
}
