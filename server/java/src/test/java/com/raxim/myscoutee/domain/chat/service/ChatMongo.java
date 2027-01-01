package com.raxim.myscoutee.domain.chat.service;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.mongodb.client.FindIterable;
import com.mongodb.client.MongoCursor;
import java.util.List;
import org.bson.Document;

final class ChatMongo {
    private ChatMongo() {}

    @SuppressWarnings("unchecked")
    static FindIterable<Document> documents(Document... values) {
        FindIterable<Document> results = mock(FindIterable.class);
        when(results.projection(any(Document.class))).thenReturn(results);
        when(results.iterator()).thenAnswer(call -> {
            var stream = List.of(values).iterator();
            MongoCursor<Document> cursor = mock(MongoCursor.class);
            when(cursor.hasNext()).thenAnswer(ignored -> stream.hasNext());
            when(cursor.next()).thenAnswer(ignored -> stream.next());
            return cursor;
        });
        return results;
    }
}
