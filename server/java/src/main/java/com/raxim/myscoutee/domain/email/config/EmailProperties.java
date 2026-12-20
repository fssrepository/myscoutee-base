package com.raxim.myscoutee.domain.email.config;

import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties("email")
public class EmailProperties extends EmailProviderSettings {
}
