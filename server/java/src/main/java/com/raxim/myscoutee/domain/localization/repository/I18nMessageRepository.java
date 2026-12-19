package com.raxim.myscoutee.domain.localization.repository;

import java.util.List;
import java.util.stream.Stream;

import org.springframework.data.mongodb.repository.Meta;
import org.springframework.data.mongodb.repository.MongoRepository;
import org.springframework.data.mongodb.repository.Query;

import com.raxim.myscoutee.domain.localization.document.I18nMessage;

public interface I18nMessageRepository extends MongoRepository<I18nMessage, String> {
    @Query("{}")
    @Meta(cursorBatchSize = 1024)
    Stream<I18nMessage> streamCatalog();

    List<I18nMessage> findByLang(String lang);
}
