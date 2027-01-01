package com.raxim.myscoutee.domain.notifications.config;

import com.mongodb.client.*;
import com.mongodb.client.model.IndexOptions;
import java.util.List;
import org.bson.Document;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.mongodb.MongoDatabaseFactory;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

@SuppressWarnings("unchecked")
class NotificationRuleIndexTest {
    private static final String OLD = "notification_rule_config_rule_key";
    private static final String CURRENT = "notification_rule_group_key";

    private MongoDatabaseFactory database(MongoCollection<Document> collection, boolean legacy) {
        var factory = mock(MongoDatabaseFactory.class);
        var db = mock(MongoDatabase.class);
        when(factory.getMongoDatabase()).thenReturn(db);
        when(db.getCollection("notificationRuleConfigs")).thenReturn(collection);
        ListIndexesIterable<Document> indexes = mock(ListIndexesIterable.class);
        MongoCursor<Document> cursor = mock(MongoCursor.class);
        when(collection.listIndexes()).thenReturn(indexes);
        when(indexes.iterator()).thenReturn(cursor);
        when(cursor.hasNext()).thenReturn(true, legacy, false);
        when(cursor.next()).thenReturn(new Document("name", CURRENT), new Document("name", OLD));
        return factory;
    }

    @Test
    void createsScopedRuleConstraintBeforeRetiringOnlyTheLegacyIndex() {
        MongoCollection<Document> real = mock(MongoCollection.class);
        MongoCollection<Document> demo = mock(MongoCollection.class);
        new NotificationIndexInitializer(database(real, true), database(demo, false)).initialize();
        for (var collection : List.of(real, demo)) {
            var order = inOrder(collection);
            var options = ArgumentCaptor.forClass(IndexOptions.class);
            order.verify(collection).createIndex(eq(new Document("baseGroupId", 1).append("ruleKey", 1)), options.capture());
            assertEquals(CURRENT, options.getValue().getName());
            assertTrue(options.getValue().isUnique());
            order.verify(collection).listIndexes();
            if (collection == real) order.verify(collection).dropIndex(OLD);
            order.verifyNoMoreInteractions();
        }
    }

    @Test
    void failedStepsStopTheMigration() {
        for (String step : List.of("create", "list", "drop")) {
            MongoCollection<Document> rules = mock(MongoCollection.class);
            var db = database(rules, true).getMongoDatabase();
            var failure = new IllegalStateException(step);
            switch (step) {
                case "create" -> when(rules.createIndex(any(), any(IndexOptions.class))).thenThrow(failure);
                case "list" -> when(rules.listIndexes()).thenThrow(failure);
                case "drop" -> doThrow(failure).when(rules).dropIndex(OLD);
            }
            assertSame(failure, assertThrows(IllegalStateException.class, () -> NotificationIndexes.rules(db)));
            if (!step.equals("drop")) verify(rules, never()).dropIndex(anyString());
        }
    }
}
