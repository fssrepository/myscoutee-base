package com.raxim.myscoutee.domain.chat.config;

import com.mongodb.client.MongoCollection;
import com.mongodb.client.MongoDatabase;
import com.mongodb.client.model.IndexOptions;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageMediaVisibilityDto;
import com.raxim.myscoutee.domain.chat.service.ChatMediaVisibilityService;
import java.util.List;
import org.bson.Document;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.mongodb.MongoDatabaseFactory;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Query;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class ChatMediaIndexTest {
    @Test
    @SuppressWarnings("unchecked")
    void createsOnlySparseAttachmentIndexesForBothDatabases() {
        var real = mock(MongoDatabaseFactory.class);
        var demo = mock(MongoDatabaseFactory.class);
        for (var factory : List.of(real, demo)) {
            var database = mock(MongoDatabase.class);
            when(factory.getMongoDatabase()).thenReturn(database);
            MongoCollection<Document> messages = mock(MongoCollection.class);
            when(database.getCollection("chatMessages")).thenReturn(messages);
        }
        new ChatMediaIndexInitializer(real, demo).ensureIndexes();
        for (var factory : List.of(real, demo)) {
            var messages = factory.getMongoDatabase().getCollection("chatMessages");
            for (var field : List.of("url", "previewUrl")) {
                var options = ArgumentCaptor.forClass(IndexOptions.class);
                verify(messages).createIndex(eq(new Document("attachments." + field, 1)), options.capture());
                assertEquals("media_attachments_" + field, options.getValue().getName());
                assertTrue(options.getValue().isSparse());
            }
            verifyNoMoreInteractions(messages);
        }
    }

    @Test
    void visibilityQueriesBothIndexesAndRetainsDeletionDates() {
        var mongo = mock(MongoTemplate.class);
        var urls = List.of("image", "preview");
        var query = ArgumentCaptor.forClass(Query.class);
        when(mongo.find(query.capture(), eq(Document.class), eq("chatMessages"))).thenReturn(List.of(
                new Document("chatId", "a"), new Document("chatId", "b").append("deletedAtIso", "when")));
        assertEquals(List.of(new ChatMessageMediaVisibilityDto("a", null), new ChatMessageMediaVisibilityDto("b", "when")),
                new ChatMediaVisibilityService(mongo).messages(urls));
        var refs = new Document("$in", urls);
        assertEquals(new Document("$or", List.of(new Document("attachments.url", refs),
                new Document("attachments.previewUrl", refs))), query.getValue().getQueryObject());
        assertEquals(new Document("chatId", 1).append("deletedAtIso", 1), query.getValue().getFieldsObject());
    }
}
