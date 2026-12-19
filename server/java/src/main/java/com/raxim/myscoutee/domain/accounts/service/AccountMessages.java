package com.raxim.myscoutee.domain.accounts.service;

import org.springframework.context.MessageSource;
import org.springframework.context.i18n.LocaleContextHolder;

/** Use the request locale and the existing, session-scoped DBMessageSource cache. */
record AccountMessages(MessageSource source) {
    String regionUnavailable() { return text("account.login.region.unavailable"); }
    String logoutError() { return text("account.logout.error"); }
    String deleteError() { return text("account.delete.error"); }

    String text(String key) {
        return source.getMessage(key, null, null, LocaleContextHolder.getLocale());
    }
}
