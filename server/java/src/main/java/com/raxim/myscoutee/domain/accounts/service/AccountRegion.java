package com.raxim.myscoutee.domain.accounts.service;

import java.util.Objects;
import org.springframework.context.MessageSource;
import org.springframework.http.HttpStatus;
import org.springframework.util.StringUtils;
import org.springframework.web.server.ResponseStatusException;

import com.raxim.myscoutee.common.dto.LocationCoordinatesDto;
import com.raxim.myscoutee.domain.access.api.RegionSecurity;
import com.raxim.myscoutee.domain.accounts.document.UserProfile;
import com.raxim.myscoutee.domain.accounts.dto.UserLocationEligibilityResponseDto;
import com.raxim.myscoutee.domain.platform.api.CountryDirectory;

public abstract class AccountRegion<P extends UserProfile> {
    final CountryDirectory countryPartitionService;
    final RegionSecurity regionSecurityProperties;
    final AccountMessages messages;

    AccountRegion(CountryDirectory countryPartitionService, RegionSecurity regionSecurityProperties,
            MessageSource messageSource) {
        this.countryPartitionService = countryPartitionService;
        this.regionSecurityProperties = regionSecurityProperties;
        this.messages = new AccountMessages(messageSource);
    }

    public UserLocationEligibilityResponseDto queryLocationEligibility(Double latitude, Double longitude) {
        if (!regionSecurityProperties.isEnabled()) {
            return new UserLocationEligibilityResponseDto(true, null, null, false, false);
        }

        if (latitude == null || longitude == null || !Double.isFinite(latitude) || !Double.isFinite(longitude)) {
            return new UserLocationEligibilityResponseDto(false, null, null, true, true);
        }

        LocationCoordinatesDto coordinates = new LocationCoordinatesDto(latitude, longitude);
        String partitionKey = countryPartitionService.resolvePartitionKey(coordinates);
        return new UserLocationEligibilityResponseDto(
                StringUtils.hasText(partitionKey),
                partitionKey,
                StringUtils.hasText(partitionKey) ? null : messages.regionUnavailable(),
                true,
                false);
    }

    String validatedLocationPartition(P current, LocationCoordinatesDto coordinates) {
        String resolved = countryPartitionService.resolvePartitionKey(coordinates, current == null ? null : current.getPartitionKey());
        String stored = current == null ? null : current.getPartitionKey();
        boolean retainsStored = StringUtils.hasText(stored)
                && sameLocation(coordinates, current.getLocationCoordinates());
        if (regionSecurityProperties.isEnabled() && coordinates != null
                && !StringUtils.hasText(resolved) && !retainsStored) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, messages.regionUnavailable());
        }
        return resolveStoredPartitionKey(resolved, stored, current);
    }

    boolean sameLocation(
            LocationCoordinatesDto requested,
            UserProfile.LocationCoordinatesRecord stored) {
        return requested != null
                && stored != null
                && Objects.equals(requested.latitude(), stored.latitude())
                && Objects.equals(requested.longitude(), stored.longitude());
    }

    String resolveStoredPartitionKey(
            String resolvedPartitionKey,
            String currentPartitionKey,
            P partitionOwner) {
        if (StringUtils.hasText(resolvedPartitionKey)) {
            return resolvedPartitionKey;
        }

        String normalizedCurrentPartitionKey = currentPartitionKey == null ? "" : currentPartitionKey.trim();
        if (StringUtils.hasText(normalizedCurrentPartitionKey)) {
            return normalizedCurrentPartitionKey;
        }

        return null;
    }
}
