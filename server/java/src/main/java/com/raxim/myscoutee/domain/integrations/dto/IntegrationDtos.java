package com.raxim.myscoutee.domain.integrations.dto;

import java.util.List;
import com.raxim.myscoutee.domain.integrations.dto.IntegrationClientDtos.IntegrationTokenDto;

public final class IntegrationDtos {
    private IntegrationDtos() {
    }

    public record IntegrationSettingsDto(
            String baseUrl, Integer maxActiveTokens, Integer maxBatchSize,
            List<IntegrationTokenDto> tokens, McpDtos.Settings mcp, long accessRevision) {
        public IntegrationSettingsDto(String baseUrl, Integer maxActiveTokens, Integer maxBatchSize,
                List<IntegrationTokenDto> tokens) {
            this(baseUrl, maxActiveTokens, maxBatchSize, tokens, null, 0);
        }
    }

}
