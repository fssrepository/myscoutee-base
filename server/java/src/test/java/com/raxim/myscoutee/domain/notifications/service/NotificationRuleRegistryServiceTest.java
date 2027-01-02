package com.raxim.myscoutee.domain.notifications.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import java.time.Instant;
import java.util.Optional;

import org.bson.Document;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.mongodb.core.FindAndModifyOptions;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.aggregation.Aggregation;
import org.springframework.data.mongodb.core.aggregation.AggregationUpdate;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;

import com.raxim.myscoutee.domain.notifications.document.NotificationRuleConfig;
import com.raxim.myscoutee.domain.notifications.repository.NotificationRuleConfigsRepository;
import com.raxim.myscoutee.domain.administration.service.AdminTelemetryService;

@org.junit.jupiter.api.Tag("standard")
class NotificationRuleRegistryServiceTest {
    private static NotificationRuleConfig scheduled(String key) {
        var rule = new NotificationRuleConfig();
        rule.setRuleKey(key);
        rule.setEnabled(true);
        rule.setTriggerKind("timed");
        rule.getTiming().setMode("interval");
        rule.getTiming().setTime("00:00");
        rule.getTiming().setIntervalSeconds(60);
        return rule;
    }

    @Test
    void snapshotInvalidatedDuringLoadIsDiscardedAndScopedToTheCurrentDatabase() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var service = new NotificationRuleRegistryService(repository, null, mock(MongoTemplate.class), null);
        var digest = scheduled("digest");
        var other = scheduled("other");
        var foreign = scheduled("digest");
        foreign.setBaseGroupId("group");
        var keys = java.util.Set.of("digest");
        when(repository.findByRuleKeyIn(keys)).thenReturn(java.util.List.of(digest, digest, foreign));
        assertThat(service.configuredGroupIds(keys)).containsExactly(null, "group");
        other.setEnabled(false);
        when(repository.findByBaseGroupId(null)).thenReturn(java.util.Arrays.asList(null, other, digest));
        assertThat(service.hasEnabledScheduledRule(keys)).isTrue();
        assertThat(service.hasEnabledScheduledRule(java.util.Set.of("missing"))).isFalse();
        var changes = mock(com.raxim.myscoutee.common.config.mongo.MongoChangeStreamService.class);
        service.watchScheduling(changes, new com.raxim.myscoutee.common.config.mongo.ScheduledMongoSessionRunner("real", "demo"));
        var disconnect = ArgumentCaptor.forClass(Runnable.class);
        var wake = ArgumentCaptor.forClass(Runnable.class);
        verify(changes).watch(eq("job-schedules"), any(), org.mockito.ArgumentMatchers.argThat(
                fields -> fields.contains("runState.scheduleStartsAtIso")), any(), disconnect.capture(), wake.capture());

        when(repository.findAll()).thenAnswer(call -> {
            wake.getValue().run();
            return java.util.List.of(other);
        }).thenReturn(java.util.List.of(foreign, other, digest)).thenReturn(java.util.List.of(foreign));
        when(repository.findByBaseGroupIdAndRuleKey(null, "digest")).thenReturn(Optional.of(digest));
        assertThat(service.configuredGroupIds(keys)).containsExactly("group", null);
        assertThat(service.hasEnabledScheduledRule(keys)).isTrue();
        assertThat(service.shouldRunScheduledRule(" digest ", Instant.now())).isTrue();
        disconnect.getValue().run();
        assertThat(service.hasEnabledScheduledRule(keys)).isFalse();
        assertThat(service.shouldRunScheduledRule("digest", Instant.now())).isFalse();
        verify(repository, times(3)).findAll();
        verify(repository).findByBaseGroupIdAndRuleKey(null, "digest");
    }

    @Test
    void scheduledAdmissionGuardsLegacyDocumentsAndUnconfiguredRules() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var mongo = mock(MongoTemplate.class);
        var service = new NotificationRuleRegistryService(repository, null, mongo, null);
        var rule = scheduled("digest");
        var now = Instant.parse("2026-03-01T10:00:00Z");
        assertThat(service.nextScheduledRunAtIso(null, now)).isEmpty();
        assertThat(service.shouldRunScheduledRule("digest", null)).isFalse();
        assertThat(service.beginQueuedRun("digest", "", "", null)).isNull();
        when(repository.findByBaseGroupIdAndRuleKey(null, "digest")).thenReturn(Optional.of(rule));
        rule.setTriggerKind("immediate");
        assertThat(service.shouldRunScheduledRule("digest", now)).isFalse();
        rule.setTriggerKind("timed");
        // Field-based Mongo materialization can bypass the null-normalizing DTO setters.
        org.springframework.test.util.ReflectionTestUtils.setField(rule, "runState", null);
        assertThat(service.nextScheduledRunAtIso(rule, null)).isNotEmpty();
        assertThat(service.shouldRunScheduledRule("digest", null)).isTrue();
        assertThat(service.beginScheduledRun("digest", "", "", null)).isNull();
        assertThat(service.beginQueuedRun("digest", "", "", null)).isNull();
        var query = ArgumentCaptor.forClass(Query.class);
        verify(mongo, times(2)).findAndModify(query.capture(), any(Update.class), any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class));
        for (var claim : query.getAllValues()) {
            assertThat(claim.getQueryObject().toJson()).contains("enabled", "runState.lastRunAtIso", "$exists");
        }

        rule.getTiming().setMode("yearly");
        rule.getTiming().setMonth(4);
        assertThat(service.shouldRunScheduledRule("digest", now)).isFalse();
        rule.getTiming().setMonth(2);
        assertThat(service.shouldRunScheduledRule("digest", now)).isTrue();
        rule.setRunState(new NotificationRuleConfig.RunState());
        rule.getRunState().setLastRunAtIso("2026-01-31T23:59:59Z");
        assertThat(service.shouldRunScheduledRule("digest", now)).isTrue();
        rule.getRunState().setLastRunAtIso("2026-02-01T00:00:00Z");
        assertThat(service.shouldRunScheduledRule("digest", now)).isFalse();
        org.springframework.test.util.ReflectionTestUtils.setField(rule, "timing", null);
        org.springframework.test.util.ReflectionTestUtils.setField(rule, "runState", null);
        assertThat(service.nextScheduledRunAtIso(rule, now)).isEmpty();
        assertThat(service.shouldRunScheduledRule("digest", now)).isTrue();
    }

    @Test
    void progressOnlyChangesTheRunningLeaseAndNeverReopensAFinishedJob() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var mongo = mock(MongoTemplate.class);
        var socket = mock(AdminNotificationSocketSessionRegistry.class);
        var service = new NotificationRuleRegistryService(repository, socket, mongo, null);
        var started = Instant.parse("2026-03-01T10:00:00Z");
        assertThat(service.updateRunProgress("digest", 1, "", "")).isNull();
        verifyNoInteractions(mongo, socket);
        var rule = scheduled("digest");
        rule.getRunState().setStartedAtIso(started.toString());
        when(repository.findByBaseGroupIdAndRuleKey(null, "digest")).thenReturn(Optional.of(rule));
        when(mongo.findAndModify(any(Query.class), any(Update.class), any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class))).thenReturn(rule).thenReturn(null);
        assertThat(service.updateRunProgress("digest", -1, "", "")).isSameAs(rule);
        assertThat(service.updateRunProgress("digest", 150, "almost", "operator", started.minusSeconds(1))).isNull();
        var guards = ArgumentCaptor.forClass(Query.class);
        var writes = ArgumentCaptor.forClass(Update.class);
        verify(mongo, times(2)).findAndModify(guards.capture(), writes.capture(), any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class));
        for (int i = 0; i < 2; i++) {
            assertThat(guards.getAllValues().get(i).getQueryObject().toJson()).contains(
                    "digest", "baseGroupId", "running", started.minusSeconds(i).toString());
            var fields = writes.getAllValues().get(i).getUpdateObject().get("$set", Document.class);
            assertThat(fields).containsEntry("runState.progressPercent", i == 0 ? 0 : 99)
                    .doesNotContainKeys("runState.startedAtIso", "runState.finishedAtIso", "runState.currentStatus");
        }
        verify(socket).broadcastRuleRuntime(rule);
        service.broadcastRunProgress("digest", rule.getRunState(), rule.getRunHistory(), " ");
        verify(socket).broadcastRuleRuntime(eq("digest"), eq(rule.getRunState()), eq(rule.getRunHistory()),
                any(), eq("notification-registry"));
    }

    @Test
    void completionRetriesRecognizeOnlyTheSameLeaseAndOutcome() {
        var start = Instant.parse("2026-03-01T10:00:00Z");
        for (String scenario : java.util.List.of("retry", "replaced", "failed", "missing", "legacy")) {
            var repository = mock(NotificationRuleConfigsRepository.class);
            var mongo = mock(MongoTemplate.class);
            var socket = mock(AdminNotificationSocketSessionRegistry.class);
            var telemetry = mock(AdminTelemetryService.class);
            var service = new NotificationRuleRegistryService(repository, socket, mongo, telemetry);
            assertThat(service.recordRun("digest", 0, "", "", "", start)).isNull();
            var rule = scheduled("digest");
            var current = scheduled("digest");
            current.getRunState().setStartedAtIso(scenario.equals("replaced") ? "later" : start.toString());
            current.getRunState().setCurrentStatus(scenario.equals("failed") ? "failed" : "completed");
            if (scenario.equals("legacy")) {
                org.springframework.test.util.ReflectionTestUtils.setField(current, "runState", null);
                org.springframework.test.util.ReflectionTestUtils.setField(rule, "runState", null);
            }
            when(repository.findByBaseGroupIdAndRuleKey(null, "digest")).thenReturn(Optional.of(rule))
                    .thenReturn(scenario.equals("missing") ? Optional.empty() : Optional.of(current));
            var saved = service.recordRun("digest", -1, "", "", "operator", start);
            assertThat(saved).isSameAs(scenario.equals("retry") ? current : null);
            verifyNoInteractions(socket, telemetry);
            var guard = ArgumentCaptor.forClass(Query.class);
            verify(mongo).findAndModify(guard.capture(), any(Update.class), any(FindAndModifyOptions.class),
                    eq(NotificationRuleConfig.class));
            assertThat(guard.getValue().getQueryObject().toJson()).contains(start.toString(), "running", "digest");
        }
    }

    @Test
    void pendingClaimAndRestoreUseTheStoredReceiptEvenAfterALostReply() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var mongo = mock(MongoTemplate.class);
        var socket = mock(AdminNotificationSocketSessionRegistry.class);
        var service = new NotificationRuleRegistryService(repository, socket, mongo, null);
        var start = Instant.parse("2026-03-01T10:00:00Z");
        var rule = scheduled("digest");
        rule.getRunState().setStartedAtIso(start.toString());
        rule.getRunState().setPendingClaimedCount(7);
        var legacy = scheduled("digest");
        org.springframework.test.util.ReflectionTestUtils.setField(legacy, "runState", null);
        when(repository.findByBaseGroupIdAndRuleKey(null, "digest")).thenReturn(Optional.of(legacy))
                .thenReturn(Optional.of(rule));
        assertThat(service.claimPendingCount("digest")).isZero();
        service.restoreClaimedPendingCount("digest", 0, "", null);
        assertThat(service.adjustPendingCount("", 1, "")).isNull();
        assertThat(service.adjustPendingCount("digest", 0, "")).isSameAs(rule);
        verifyNoInteractions(mongo);
        when(mongo.findAndModify(any(Query.class), any(AggregationUpdate.class), any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class))).thenReturn(rule).thenReturn(rule).thenReturn(null)
                .thenReturn(legacy).thenReturn(scheduled("digest"));
        assertThat(service.adjustPendingCount(" digest ", -2, "")).isSameAs(rule);
        assertThat(service.claimPendingCount("digest")).isEqualTo(7);
        for (int i = 0; i < 3; i++) assertThat(service.claimPendingCount("digest", start)).isZero();
        service.restoreClaimedPendingCount("digest", 0, "");
        var queries = ArgumentCaptor.forClass(Query.class);
        var writes = ArgumentCaptor.forClass(AggregationUpdate.class);
        verify(mongo, times(5)).findAndModify(queries.capture(), writes.capture(), any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class));
        assertThat(writes.getAllValues().get(0).toPipeline(Aggregation.DEFAULT_CONTEXT).toString())
                .contains("$max", "$ifNull", "-2", "records");
        assertThat(queries.getAllValues().get(1).getQueryObject().toJson()).contains(start.toString(), "running");
        assertThat(writes.getAllValues().get(1).toPipeline(Aggregation.DEFAULT_CONTEXT).toString())
                .contains("$cond", "runState.pendingClaimStartedAtIso", "$add", start.toString());
        var restore = ArgumentCaptor.forClass(AggregationUpdate.class);
        var guard = ArgumentCaptor.forClass(Query.class);
        verify(mongo).updateFirst(guard.capture(), restore.capture(), eq(NotificationRuleConfig.class));
        assertThat(guard.getValue().getQueryObject().toJson()).contains("runState.pendingClaimStartedAtIso",
                "runState.startedAtIso", start.toString(), "running");
        assertThat(restore.getValue().toPipeline(Aggregation.DEFAULT_CONTEXT).toString())
                .contains("$add", "$runState.pendingClaimedCount", "records");
        verify(socket).broadcastRuleRuntime(rule);
    }

    @Test
    void outboxCountIsScopedAndOnlyUpdatesChangedProjections() {
        var mongo = mock(MongoTemplate.class);
        var service = new NotificationRuleRegistryService(null, null, mongo, null);
        var items = com.raxim.myscoutee.domain.notifications.document.NotificationOutboxItem.class;
        when(mongo.count(any(Query.class), eq(items))).thenReturn(Long.MAX_VALUE);
        service.refreshOutboxPendingCount();
        var query = ArgumentCaptor.forClass(Query.class);
        verify(mongo).count(query.capture(), eq(items));
        assertThat(query.getValue().getQueryObject().toJson()).contains("baseGroupId", "pending", "running");
        var update = ArgumentCaptor.forClass(Update.class);
        verify(mongo).updateFirst(query.capture(), update.capture(), eq(NotificationRuleConfig.class));
        assertThat(query.getValue().getQueryObject().toJson()).contains("notification-outbox", "$ne", "runState.pendingCountUnit");
        assertThat(update.getValue().getUpdateObject().get("$set", Document.class))
                .containsEntry("runState.pendingCount", Integer.MAX_VALUE);
    }

    @Test
    void editsAreOrderedAndPartialSavesRefreshTheSnapshotWithoutReplacingWorkerFields() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var mongo = mock(MongoTemplate.class);
        var service = new NotificationRuleRegistryService(repository, null, mongo, null);
        var z = scheduled("z");
        var b = scheduled("b");
        var local = scheduled("local");
        local.setPriority(1);
        b.setPriority(1);
        local.setLabel("existing");
        local.setEnabled(false);
        org.springframework.test.util.ReflectionTestUtils.setField(local, "runState", null);
        var blank = scheduled(" ");
        when(repository.findByBaseGroupId(null)).thenReturn(java.util.Arrays.asList(z, null, local, b, blank));
        assertThat(service.saveRules(null, "")).containsExactly(b, local, z);
        assertThat(service.saveRules(java.util.List.of(), "")).containsExactly(b, local, z);
        service.watchScheduling(mock(com.raxim.myscoutee.common.config.mongo.MongoChangeStreamService.class),
                new com.raxim.myscoutee.common.config.mongo.ScheduledMongoSessionRunner("same", "same"));
        var edit = scheduled(" local ");
        edit.setAdminManageable(true);
        var submittedHistory = new NotificationRuleConfig.RunHistoryEntry();
        submittedHistory.setStatus("completed");
        edit.setRunHistory(java.util.List.of(submittedHistory));
        var saved = scheduled("local");
        saved.setLabel("new label");
        when(mongo.findAndModify(any(Query.class), any(Update.class), any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class))).thenReturn(saved);
        when(repository.findAll()).thenReturn(java.util.List.of(saved));
        org.assertj.core.api.Assertions.assertThatThrownBy(() ->
                service.saveRules(java.util.Arrays.asList(null, blank, edit, edit, scheduled("missing")), " "))
                .isInstanceOf(org.springframework.web.server.ResponseStatusException.class)
                .hasMessageContaining("400");
        assertThat(local.getEnabled()).isFalse();
        assertThat(service.hasEnabledScheduledRule(java.util.Set.of("local"))).isTrue();
        verify(repository).findAll();
        var changes = ArgumentCaptor.forClass(Update.class);
        verify(mongo, times(2)).findAndModify(any(Query.class), changes.capture(), any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class));
        assertThat(changes.getAllValues().getFirst().getUpdateObject().get("$set", Document.class))
                .containsEntry("label", "existing").containsEntry("updatedUser", "notification-registry")
                .containsEntry("adminManageable", true).doesNotContainKeys("runState", "runHistory", "parameters");
        assertThat(local.getRunHistory()).isEmpty();
        assertThat(changes.getValue().getUpdateObject().get("$set", Document.class)).containsEntry("label", "new label");
        when(mongo.findAndModify(any(Query.class), any(Update.class), any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class))).thenReturn(null);
        org.assertj.core.api.Assertions.assertThatThrownBy(() -> service.saveRules(java.util.List.of(edit), "operator"))
                .isInstanceOf(org.springframework.web.server.ResponseStatusException.class).hasMessageContaining("400");
    }

    @Test
    void explicitParametersKeepOptionsAndNormalizeNumbersTextAndTranslationKeys() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var mongo = mock(MongoTemplate.class);
        var service = new NotificationRuleRegistryService(repository, null, mongo, null);
        var current = scheduled("digest");
        current.setAdminManageable(true);
        when(repository.findByBaseGroupId(null)).thenReturn(java.util.List.of(current));
        when(mongo.findAndModify(any(Query.class), any(Update.class), any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class))).thenReturn(current);
        var edit = scheduled("digest");
        var text = new NotificationRuleConfig.ParameterField();
        text.setKey(" field ");
        text.setValueType(" text ");
        text.setGroup(" #HTTP  Status2Code-- ");
        text.setTextValue(" value ");
        var option = new NotificationRuleConfig.ParameterOption();
        option.setLabelKey("option.v");
        text.setOptions(java.util.List.of(option));
        var empty = new NotificationRuleConfig.ParameterField();
        var count = new NotificationRuleConfig.ParameterField();
        count.setKey("n");
        count.setReadOnly(true);
        count.setNumberValue(1.5);
        var missing = new NotificationRuleConfig.ParameterField();
        missing.setKey("default");
        missing.setOptions(null);
        var invalid = new NotificationRuleConfig.ParameterField();
        invalid.setKey("invalid");
        invalid.setNumberValue(Double.NaN);
        org.springframework.test.util.ReflectionTestUtils.setField(invalid, "options", null);
        edit.setParameters(java.util.Arrays.asList(null, empty, text, count, missing, invalid));
        service.saveRules(java.util.List.of(edit), "admin");
        var changes = ArgumentCaptor.forClass(Update.class);
        verify(mongo).findAndModify(any(Query.class), changes.capture(), any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class));
        var fields = changes.getValue().getUpdateObject().get("$set", Document.class);
        assertThat(fields).containsEntry("adminManageable", true);
        var params = fields.getList("parameters", NotificationRuleConfig.ParameterField.class);
        assertThat(params).extracting(NotificationRuleConfig.ParameterField::getKey)
                .containsExactly("field", "n", "default", "invalid");
        assertThat(params.get(0).getGroupKey()).isEqualTo("admin.params.group.http.status2.code");
        assertThat(params.get(0).getLabelKey()).isEqualTo("admin.params.field.field");
        assertThat(params.get(0).getTextValue()).isEqualTo("value");
        assertThat(params.get(0).getOptions()).containsExactly(option);
        assertThat(params.get(1).getNumberValue()).isEqualTo(1.5);
        assertThat(params.get(1).getReadOnly()).isTrue();
        assertThat(params.get(2).getNumberValue()).isZero();
        assertThat(params.get(3).getNumberValue()).isZero();
        assertThat(params.get(3).getOptions()).isEmpty();
    }

    @Test
    void legacyEditsAndEmptyCalendarsUseDefaultsWithoutWritingMissingParameters() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var mongo = mock(MongoTemplate.class);
        var service = new NotificationRuleRegistryService(repository, null, mongo, null);
        var current = scheduled("digest");
        when(repository.findByBaseGroupId(null)).thenReturn(java.util.List.of(current));
        when(repository.findByBaseGroupIdAndRuleKey(null, "digest")).thenReturn(Optional.of(current));
        when(mongo.findAndModify(any(Query.class), any(Update.class), any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class))).thenReturn(current);
        assertThat(service.resolveAdminManageable(null, null)).isFalse();
        var edit = scheduled("digest");
        for (String property : java.util.List.of("timing", "message", "channels", "scheduleSlots", "parameters"))
            org.springframework.test.util.ReflectionTestUtils.setField(edit, property, null);
        service.saveRules(java.util.List.of(edit), "operator");
        var changes = ArgumentCaptor.forClass(Update.class);
        verify(mongo).findAndModify(any(Query.class), changes.capture(), any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class));
        var fields = changes.getValue().getUpdateObject().get("$set", Document.class);
        assertThat(fields).doesNotContainKey("parameters");
        assertThat(fields.get("message", NotificationRuleConfig.MessageTemplate.class).getCtaPath()).isEqualTo("/game");
        assertThat(fields.get("channels", NotificationRuleConfig.DeliveryChannels.class).getPushEnabled()).isFalse();
        assertThat(fields.get("timing", NotificationRuleConfig.Timing.class).getMode()).isEqualTo("immediate");
        var slot = new NotificationRuleConfig.ScheduleSlot();
        current.setScheduleSlots(java.util.List.of(slot));
        for (String frequency : java.util.List.of("monthly", "yearly", "bi-weekly")) {
            slot.setFrequency(frequency);
            assertThat(service.shouldRunScheduledRule("digest", Instant.parse("2026-03-01T10:00:00Z"))).isTrue();
        }
        edit.setTiming(null);
        edit.setScheduleSlots(null);
        edit.setChannels(null);
        edit.setMessage(null);
        edit.setParameters(null);
        edit.setRunHistory(null);
        assertThat(edit.getTiming()).isNotNull();
        assertThat(edit.getScheduleSlots()).isEmpty();
        assertThat(edit.getChannels()).isNotNull();
        assertThat(edit.getMessage()).isNotNull();
        assertThat(edit.getParameters()).isEmpty();
        assertThat(edit.getRunHistory()).isEmpty();
    }

    @Test
    void skippedLegacyRunHasZeroDurationForMalformedStartAndRetainsPendingClaims() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var mongo = mock(MongoTemplate.class);
        var telemetry = mock(AdminTelemetryService.class);
        var service = new NotificationRuleRegistryService(repository, mock(AdminNotificationSocketSessionRegistry.class),
                mongo, telemetry);
        var rule = scheduled("digest");
        rule.getRunState().setStartedAtIso("invalid");
        when(repository.findByBaseGroupIdAndRuleKey(null, "digest")).thenReturn(Optional.of(rule));
        when(mongo.findAndModify(any(Query.class), any(Update.class), any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class))).thenReturn(rule);
        assertThat(service.recordRun("digest", 3, "skipped", "later", "worker")).isSameAs(rule);
        var changes = ArgumentCaptor.forClass(Update.class);
        verify(mongo).findAndModify(any(Query.class), changes.capture(), any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class));
        var fields = changes.getValue().getUpdateObject().get("$set", Document.class);
        assertThat(fields).containsEntry("runState.durationMillis", 0L).doesNotContainKey("runState.pendingClaimedCount");
        verify(telemetry).record(eq("jobs.run.skipped"), eq("jobs"), eq("digest"), eq("worker"), eq(1L), any());
    }

    @Test
    void savingLargeIntervalsPreservesBothLegacyDurationsIndependently() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var mongo = mock(MongoTemplate.class);
        var service = new NotificationRuleRegistryService(repository, null, mongo, null);
        var current = new NotificationRuleConfig();
        current.setRuleKey("digest");
        when(repository.findByBaseGroupId(null)).thenReturn(java.util.List.of(current));
        record Sample(Integer amount, String unit, Integer seconds, Integer minutes,
                String expectedUnit, int expectedSeconds, int expectedMinutes, String cron) {}
        for (var test : java.util.List.of(
                new Sample(100, "years", null, null, "years", Integer.MAX_VALUE, 52_560_000, "@every 100 years @ 07:05"),
                new Sample(Integer.MAX_VALUE, "years", null, null, "years", Integer.MAX_VALUE, Integer.MAX_VALUE,
                        "@every 2147483647 years @ 07:05"),
                new Sample(null, null, null, Integer.MAX_VALUE, "minutes", Integer.MAX_VALUE, Integer.MAX_VALUE,
                        "0 0/2147483647 * * * ?"),
                new Sample(1, "invalid", 13, null, "seconds", 13, 1, "0/13 * * * * ?"),
                new Sample(null, null, 172800, null, "days", 172800, 2880, "0 5 7 1/2 * ?"),
                new Sample(null, null, 7200, null, "hours", 7200, 120, "0 5 0/2 * * ?"))) {
            var timing = new NotificationRuleConfig.Timing();
            timing.setTime("07:05");
            timing.setIntervalUnit(test.unit());
            timing.setIntervalAmount(test.amount());
            timing.setIntervalSeconds(test.seconds());
            timing.setIntervalMinutes(test.minutes());
            var edit = new NotificationRuleConfig();
            edit.setRuleKey("digest");
            edit.setTriggerKind("scheduled_process");
            edit.setTiming(timing);
            when(mongo.findAndModify(any(Query.class), any(Update.class), any(FindAndModifyOptions.class),
                    eq(NotificationRuleConfig.class))).thenReturn(current);
            service.saveRules(java.util.List.of(edit), "operator");
            var changes = ArgumentCaptor.forClass(Update.class);
            verify(mongo).findAndModify(any(Query.class), changes.capture(), any(FindAndModifyOptions.class),
                    eq(NotificationRuleConfig.class));
            org.mockito.Mockito.clearInvocations(mongo);
            var fields = changes.getValue().getUpdateObject().get("$set", Document.class);
            assertThat(fields).doesNotContainKeys("parameters", "baseGroupId", "runState", "runHistory", "createdUser");
            var normalized = fields.get("timing", NotificationRuleConfig.Timing.class);
            assertThat(normalized.getIntervalUnit()).isEqualTo(test.expectedUnit());
            assertThat(normalized.getIntervalSeconds()).isEqualTo(test.expectedSeconds());
            assertThat(normalized.getIntervalMinutes()).isEqualTo(test.expectedMinutes());
            assertThat(normalized.getCronExpression()).isEqualTo(test.cron());
        }
    }

    @Test
    void intervalPreviewAndAdmissionUseTheSameCalendarBoundaries() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var service = new NotificationRuleRegistryService(repository, null, mock(MongoTemplate.class), null);
        var rule = new NotificationRuleConfig();
        rule.setEnabled(true);
        rule.setTriggerKind("timed");
        var state = new NotificationRuleConfig.RunState();
        rule.setRunState(state);
        var timing = new NotificationRuleConfig.Timing();
        timing.setMode("interval");
        timing.setTime("00:00");
        rule.setTiming(timing);
        when(repository.findByBaseGroupIdAndRuleKey(null, "digest")).thenReturn(Optional.of(rule));

        record Boundary(String zone, String unit, String last, String next) {}
        for (var test : java.util.List.of(
                new Boundary("UTC", "seconds", "2026-01-01T23:59:59Z", "2026-01-02T00:00:00Z"),
                new Boundary("UTC", "hours", "2026-01-01T23:05:07Z", "2026-01-02T00:05:07Z"),
                new Boundary("UTC", "weeks", "2026-01-31T08:05:00Z", "2026-02-07T08:05:00Z"),
                new Boundary("UTC", "years", "2024-02-29T08:05:00Z", "2025-02-28T08:05:00Z"),
                new Boundary("UTC", "minutes", "2026-09-02T06:49:51.458Z", "2026-09-02T06:50:00Z"),
                new Boundary("Europe/Budapest", "days", "2026-03-28T08:00:00Z", "2026-03-29T07:00:00Z"),
                new Boundary("Europe/Budapest", "days", "2026-03-28T01:30:00Z", "2026-03-29T01:30:00Z"),
                new Boundary("Europe/Budapest", "days", "2026-10-24T00:30:00Z", "2026-10-25T00:30:00Z"),
                new Boundary("UTC", "months", "2026-01-31T02:00:00Z", "2026-02-28T02:00:00Z"),
                new Boundary("Europe/Bratislava", "weeks", "2025-10-26T01:30:00Z", "2026-10-25T01:30:00Z"))) {
            var next = Instant.parse(test.next());
            timing.setTimezone(test.zone());
            timing.setIntervalUnit(test.unit());
            timing.setIntervalAmount(test.zone().equals("Europe/Bratislava") ? 52 : 1);
            state.setLastRunAtIso(test.last());
            assertThat(service.nextScheduledRunAtIso(rule, next)).isEqualTo(test.next());
            assertThat(service.shouldRunScheduledRule("digest", next.minusNanos(1))).isFalse();
            assertThat(service.shouldRunScheduledRule("digest", next)).isTrue();
        }

        var now = Instant.parse("2026-03-01T02:00:00Z");
        timing.setTimezone("Bad/Zone");
        assertThat(service.nextScheduledRunAtIso(rule, now)).isEmpty();
        assertThat(service.shouldRunScheduledRule("digest", now)).isFalse();
        timing.setTimezone("UTC");
        state.setLastRunAtIso(null);
        timing.setTime("25:00");
        assertThat(service.nextScheduledRunAtIso(rule, now)).isEmpty();
        assertThat(service.shouldRunScheduledRule("digest", now)).isFalse();
        timing.setTime(null);
        assertThat(service.nextScheduledRunAtIso(rule, now)).isEqualTo(now.toString());
        assertThat(service.shouldRunScheduledRule("digest", now)).isFalse();
        assertThat(service.shouldRunScheduledRule("digest", now.plusSeconds(7 * 3600))).isTrue();
    }

    @Test
    void scheduledSlotsUseTheLatestLocalOccurrenceAndClampMonthEnds() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var service = new NotificationRuleRegistryService(repository, null, mock(MongoTemplate.class), null);
        var rule = new NotificationRuleConfig();
        rule.setEnabled(true);
        rule.setTriggerKind("timed");
        var state = new NotificationRuleConfig.RunState();
        state.setLastRunAtIso("2026-02-27T23:59:59Z");
        rule.setRunState(state);
        when(repository.findByBaseGroupIdAndRuleKey(null, "digest")).thenReturn(Optional.of(rule));
        var now = Instant.parse("2026-03-01T02:00:00Z");
        var skipped = new NotificationRuleConfig.ScheduleSlot();
        skipped.setEnabled(false);
        var invalid = new NotificationRuleConfig.ScheduleSlot();
        invalid.setTimezone("Bad/Zone");
        var slot = new NotificationRuleConfig.ScheduleSlot();
        slot.setDayOfWeek(6);
        slot.setTime("03:00");
        var timing = new NotificationRuleConfig.Timing();
        rule.setTiming(timing);
        rule.setScheduleSlots(java.util.Arrays.asList(null, skipped, invalid, slot));
        record Window(String frequency, String day, boolean due) {}
        for (var test : java.util.List.of(
                new Window("one-time", "2026-02-30", false), new Window("one-time", "2026-02-28", true),
                new Window("one-time", "2026-03-02", false), new Window("bi-weekly", "2026-02-28", true),
                new Window("bi-weekly", "2026-02-21", false), new Window("yearly", "2024-02-29", true),
                new Window("yearly", "2025-03-02", false), new Window("monthly", "2026-01-31", true),
                new Window("monthly", "2026-01-01", false), new Window("daily", "", true))) {
            slot.setFrequency(test.frequency());
            slot.setDate(test.day());
            assertThat(service.shouldRunScheduledRule("digest", now)).as(test.toString()).isEqualTo(test.due());
            assertThat(service.nextScheduledRunAtIso(rule, now)).isEmpty();
        }
        // On the spring transition day, the previous day's slot still belongs at 02:30.
        slot.setTimezone("Europe/Bratislava");
        slot.setTime("02:30");
        state.setLastRunAtIso("2026-03-28T02:00:00Z");
        assertThat(service.shouldRunScheduledRule("digest", Instant.parse("2026-03-29T00:00:00Z"))).isFalse();
        assertThat(service.shouldRunScheduledRule("digest", Instant.parse("2026-03-29T01:30:00Z"))).isTrue();

        rule.setScheduleSlots(null);
        rule.setRunState(null);
        timing.setMode("yearly");
        timing.setMonth(2);
        timing.setDayOfMonth(29);
        assertThat(service.shouldRunScheduledRule("digest", now)).isTrue();
        assertThat(service.nextScheduledRunAtIso(rule, now)).isEqualTo("2026-02-28T09:00:00Z");
        timing.setTime("99:99");
        assertThat(service.nextScheduledRunAtIso(rule, now)).isEmpty();
        assertThat(service.shouldRunScheduledRule("digest", now)).isFalse();
        timing.setMode("manual");
        assertThat(service.nextScheduledRunAtIso(rule, now)).isEmpty();
        assertThat(service.shouldRunScheduledRule("digest", now)).isFalse();
    }

    @Test
    void weeklySlotsRespectImportCompletionAndReactivation() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var service = new NotificationRuleRegistryService(repository, null, mock(MongoTemplate.class), null);
        var rule = new NotificationRuleConfig();
        rule.setRuleKey("digest");
        rule.setEnabled(true);
        rule.setTriggerKind("scheduled_process");
        var slot = new NotificationRuleConfig.ScheduleSlot();
        slot.setFrequency("weekly");
        slot.setDayOfWeek(3);
        slot.setTime("03:00");
        rule.setScheduleSlots(java.util.List.of(slot));
        var state = new NotificationRuleConfig.RunState();
        rule.setRunState(state);
        when(repository.findByBaseGroupIdAndRuleKey(null, "digest")).thenReturn(Optional.of(rule));
        Instant wednesday = Instant.parse("2026-12-30T03:00:00Z");
        assertThat(service.shouldRunScheduledRule("digest", wednesday)).isTrue();
        for (String invalid : java.util.List.of("", "invalid")) {
            state.setScheduleStartsAtIso(invalid);
            assertThat(service.shouldRunScheduledRule("digest", wednesday)).isFalse();
        }
        state.setScheduleStartsAtIso(wednesday.minusSeconds(86400).toString());
        assertThat(service.shouldRunScheduledRule("digest", wednesday.minusSeconds(1))).isFalse();
        state.setScheduleStartsAtIso(wednesday.toString());
        assertThat(service.shouldRunScheduledRule("digest", wednesday)).isTrue();
        state.setLastRunAtIso(wednesday.plusSeconds(1).toString());
        assertThat(service.shouldRunScheduledRule("digest", wednesday.plusSeconds(3600))).isFalse();
        assertThat(service.shouldRunScheduledRule("digest", wednesday.plusSeconds(7 * 86400))).isTrue();
        state.setScheduleStartsAtIso(wednesday.plusSeconds(8 * 86400).toString());
        assertThat(service.shouldRunScheduledRule("digest", wednesday.plusSeconds(9 * 86400))).isFalse();
    }

    @Test
    void onlyReactivationOfAnImportedScheduleRestartsItsClock() throws Exception {
        for (String scenario : java.util.List.of("activate", "disable", "missing", "legacy", "active", "unknown")) {
            var repository = mock(NotificationRuleConfigsRepository.class);
            var mongo = mock(MongoTemplate.class);
            var service = new NotificationRuleRegistryService(repository, null, mongo, null);
            var current = new NotificationRuleConfig();
            current.setEnabled(scenario.equals("active"));
            if (scenario.equals("unknown")) current.setEnabled(null);
            current.setRuleKey("digest");
            var state = new NotificationRuleConfig.RunState();
            if (!scenario.equals("legacy")) state.setScheduleStartsAtIso("2026-01-01T10:00:00Z");
            current.setRunState(scenario.equals("missing") ? null : state);
            assertThat(new com.fasterxml.jackson.databind.ObjectMapper().writeValueAsString(state))
                    .doesNotContain("scheduleStartsAtIso");
            when(repository.findByBaseGroupId(null)).thenReturn(java.util.List.of(current));
            var edit = new NotificationRuleConfig();
            edit.setRuleKey("digest");
            edit.setEnabled(!scenario.equals("disable"));
            when(mongo.findAndModify(any(Query.class), any(Update.class), any(FindAndModifyOptions.class),
                    eq(NotificationRuleConfig.class))).thenReturn(current);
            service.saveRules(java.util.List.of(edit), "operator");
            var changes = ArgumentCaptor.forClass(Update.class);
            verify(mongo).findAndModify(any(Query.class), changes.capture(), any(FindAndModifyOptions.class), eq(NotificationRuleConfig.class));
            var fields = changes.getValue().getUpdateObject().get("$set", Document.class);
            if (scenario.equals("activate")) {
                assertThat(fields).containsEntry("runState.scheduleStartsAtIso", fields.getString("updatedDate"));
            } else {
                assertThat(fields).doesNotContainKey("runState.scheduleStartsAtIso");
            }
        }
    }

    @Test
    void telemetryWorkerKeepsHistoryAndFailuresWithoutFeedingItselfOnSuccess() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var mongo = mock(MongoTemplate.class);
        var telemetry = mock(AdminTelemetryService.class);
        var socket = mock(AdminNotificationSocketSessionRegistry.class);
        var service = new NotificationRuleRegistryService(repository, socket, mongo, telemetry);
        var rule = new NotificationRuleConfig();
        rule.setRuleKey("admin-telemetry"); rule.setEnabled(true);
        when(repository.findByBaseGroupIdAndRuleKey(null, "admin-telemetry")).thenReturn(Optional.of(rule));
        when(mongo.findAndModify(any(Query.class), any(Update.class), any(FindAndModifyOptions.class), eq(NotificationRuleConfig.class)))
                .thenReturn(rule);
        service.beginRun("admin-telemetry", "start", "admin-telemetry");
        service.recordRun("admin-telemetry", 0, "completed", "done", "admin-telemetry");
        verifyNoInteractions(telemetry);
        verify(socket, times(2)).broadcastRuleRuntime(rule);
        var updates = ArgumentCaptor.forClass(Update.class);
        verify(mongo, times(2)).findAndModify(any(Query.class), updates.capture(), any(FindAndModifyOptions.class), eq(NotificationRuleConfig.class));
        var terminal = updates.getAllValues().get(1).getUpdateObject();
        assertThat(terminal.get("$push", Document.class)).containsKey("runHistory");
        assertThat(terminal.get("$set", Document.class)).containsEntry("runState.lastRunStatus", "completed");
        service.recordRun("admin-telemetry", 0, "failed", "failure", "admin-telemetry");
        verify(telemetry).record(eq("jobs.run.failed"), eq("jobs"), eq("admin-telemetry"), eq("admin-telemetry"), eq(1L), any());
    }

    @Test
    @SuppressWarnings("unchecked")
    void unchangedSchedulesAreReadFromStreamSnapshotButDueAdmissionRemainsAuthoritative() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var mongo = mock(MongoTemplate.class);
        var service = new NotificationRuleRegistryService(repository,
                mock(AdminNotificationSocketSessionRegistry.class), mongo, mock(AdminTelemetryService.class));
        var rule = new NotificationRuleConfig(); rule.setRuleKey("rule"); rule.setEnabled(false);
        when(repository.findAll()).thenReturn(java.util.List.of(rule));
        var changes = mock(com.raxim.myscoutee.common.config.mongo.MongoChangeStreamService.class);
        service.watchScheduling(changes, new com.raxim.myscoutee.common.config.mongo.ScheduledMongoSessionRunner("same", "same"));
        var callback = ArgumentCaptor.forClass(java.util.function.Supplier.class);
        verify(changes).watch(eq("job-schedules"), any(), any(), callback.capture(), any(), any());
        callback.getValue().get();
        org.mockito.Mockito.clearInvocations(repository);
        try {
            for (var mode : com.raxim.myscoutee.common.config.mongo.MongoSessionMode.values()) {
                com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext.set(mode);
                for (int i = 0; i < 5; i++) {
                    assertThat(service.configuredGroupIds(java.util.Set.of("rule"))).containsExactly((String) null);
                    assertThat(service.beginScheduledRun("rule", "tick", "worker", Instant.now())).isNull();
                    assertThat(service.shouldRunScheduledRule("rule", Instant.now())).isFalse();
                }
            }
            verifyNoInteractions(repository, mongo);
            var enabled = new NotificationRuleConfig(); enabled.setRuleKey("rule"); enabled.setEnabled(true);
            enabled.setTriggerKind("scheduled_process");
            var timing = new NotificationRuleConfig.Timing(); timing.setMode("interval");
            timing.setIntervalAmount(1); timing.setIntervalUnit("minutes"); timing.setTimezone("UTC"); timing.setTime("00:00"); enabled.setTiming(timing);
            when(repository.findAll()).thenReturn(java.util.List.of(enabled));
            callback.getValue().get();
            // A disable racing after the stream snapshot must still prevent the actual claim.
            when(repository.findByBaseGroupIdAndRuleKey(null, "rule")).thenReturn(Optional.of(rule));
            assertThat(service.beginScheduledRun("rule", "tick", "worker", Instant.now())).isNull();
            verify(repository).findByBaseGroupIdAndRuleKey(null, "rule");
            verifyNoInteractions(mongo);
        } finally { com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext.clear(); }
    }

    @Test
    void scheduledClaimAloneRejectsMissingDisabledAndNotDueRulesWithoutWriting() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var mongo = mock(MongoTemplate.class);
        var telemetry = mock(AdminTelemetryService.class);
        var service = new NotificationRuleRegistryService(repository,
                mock(AdminNotificationSocketSessionRegistry.class), mongo, telemetry);
        var now = Instant.parse("2026-10-09T00:00:30Z");
        String key = "rule";
        when(repository.findByBaseGroupIdAndRuleKey(null, key)).thenReturn(Optional.empty());
        assertThat(service.beginScheduledRun(key, "scheduled", key, now)).isNull();
        var rule = new NotificationRuleConfig();
        rule.setRuleKey(key);
        rule.setEnabled(false);
        when(repository.findByBaseGroupIdAndRuleKey(null, key)).thenReturn(Optional.of(rule));
        assertThat(service.beginScheduledRun(key, "scheduled", key, now)).isNull();
        rule.setEnabled(true);
        rule.setTriggerKind("scheduled_process");
        var timing = new NotificationRuleConfig.Timing();
        timing.setMode("interval"); timing.setIntervalAmount(1); timing.setIntervalUnit("minutes");
        timing.setTimezone("UTC");
        rule.setTiming(timing);
        var state = new NotificationRuleConfig.RunState();
        state.setLastRunAtIso("2026-10-09T00:00:00Z"); rule.setRunState(state);
        assertThat(service.beginScheduledRun(key, "scheduled", key, now)).isNull();
        verifyNoInteractions(mongo, telemetry);
    }

    @Test
    void dueQueuedWorkHonorsSuspensionAndClaimsTheEnabledRuleAtomically() {
        var repository = mock(NotificationRuleConfigsRepository.class);
        var mongo = mock(MongoTemplate.class);
        var service = new NotificationRuleRegistryService(repository,
                mock(AdminNotificationSocketSessionRegistry.class), mongo, mock(AdminTelemetryService.class));
        var rule = new NotificationRuleConfig();
        rule.setRuleKey("account-deletion-warning");
        rule.setEnabled(false);
        when(repository.findByBaseGroupIdAndRuleKey(null, rule.getRuleKey())).thenReturn(Optional.of(rule));
        assertThat(service.beginQueuedRun(rule.getRuleKey(), "retry", rule.getRuleKey(), Instant.now())).isNull();
        verifyNoInteractions(mongo);
        rule.setEnabled(true);
        service.beginQueuedRun(rule.getRuleKey(), "retry", rule.getRuleKey(), Instant.now());
        var query = ArgumentCaptor.forClass(Query.class);
        verify(mongo).findAndModify(query.capture(), any(Update.class), any(FindAndModifyOptions.class), eq(NotificationRuleConfig.class));
        assertThat(query.getValue().getQueryObject().toJson()).contains("\"enabled\": true", "runState.currentStatus", "runState.lastRunAtIso");
    }

    @Test
    void nonManualWorkersAreRecordedAsScheduledRegardlessOfTheirRunnerId() {
        assertThat(runHistoryTrigger(
                NotificationRuleRegistryService.RULE_ACCOUNT_PURGE,
                false,
                "affinity-recompute"))
                .isEqualTo("scheduled");
    }

    @Test
    void randomGraphDistinguishesScheduledAndAdminRuns() {
        assertThat(runHistoryTrigger(
                NotificationRuleRegistryService.RULE_NOTIFICATION_OUTBOX,
                true,
                "scheduler"))
                .isEqualTo("scheduled");
        assertThat(runHistoryTrigger(
                NotificationRuleRegistryService.RULE_NOTIFICATION_OUTBOX,
                true,
                "admin-user"))
                .isEqualTo("manual");
    }

    @Test
    void scheduledRunSkipsAWindowClaimedByManualRunAndWaitsForTheNextInterval() {
        NotificationRuleConfigsRepository repository =
                mock(NotificationRuleConfigsRepository.class);
        AdminNotificationSocketSessionRegistry socketRegistry =
                mock(AdminNotificationSocketSessionRegistry.class);
        MongoTemplate mongoTemplate = mock(MongoTemplate.class);
        AdminTelemetryService adminTelemetryService = mock(AdminTelemetryService.class);
        NotificationRuleConfig rule = new NotificationRuleConfig();
        rule.setRuleKey(NotificationRuleRegistryService.RULE_NOTIFICATION_OUTBOX);
        rule.setEnabled(true);
        rule.setTriggerKind("scheduled_process");
        NotificationRuleConfig.Timing timing = new NotificationRuleConfig.Timing();
        timing.setMode("interval");
        timing.setIntervalAmount(1);
        timing.setIntervalUnit("minutes");
        timing.setTime("00:00");
        timing.setTimezone("UTC");
        rule.setTiming(timing);
        NotificationRuleConfig.RunState runState = new NotificationRuleConfig.RunState();
        runState.setCurrentStatus("running");
        runState.setStartedAtIso("2026-07-31T10:01:00Z");
        runState.setLastRunAtIso("2026-07-31T10:00:00Z");
        rule.setRunState(runState);
        when(repository.findByBaseGroupIdAndRuleKey(null, rule.getRuleKey())).thenReturn(Optional.of(rule));
        NotificationRuleRegistryService service =
                new NotificationRuleRegistryService(
                        repository,
                        socketRegistry,
                        mongoTemplate,
                        adminTelemetryService);

        Instant scheduledWindow = Instant.parse("2026-07-31T10:02:00Z");
        assertThat(service.shouldRunScheduledRule(rule.getRuleKey(), scheduledWindow)).isTrue();
        assertThat(service.beginScheduledRun(
                rule.getRuleKey(),
                "scheduled",
                "scheduler",
                scheduledWindow))
                .isNull();

        ArgumentCaptor<Query> queryCaptor = ArgumentCaptor.forClass(Query.class);
        verify(mongoTemplate).findAndModify(
                queryCaptor.capture(),
                any(Update.class),
                any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class));
        assertThat(queryCaptor.getValue().getQueryObject().toJson())
                .contains("\"runState.currentStatus\"")
                .contains("\"$ne\"")
                .contains("\"running\"");
        verifyNoInteractions(adminTelemetryService);

        runState.setCurrentStatus("completed");
        runState.setLastRunAtIso("2026-07-31T10:02:30Z");
        assertThat(service.shouldRunScheduledRule(
                rule.getRuleKey(),
                Instant.parse("2026-07-31T10:02:59Z")))
                .isFalse();
        assertThat(service.shouldRunScheduledRule(
                rule.getRuleKey(),
                Instant.parse("2026-07-31T10:03:00Z")))
                .isTrue();
    }

    @Test
    void nextScheduledRunUsesPersistedIntervalAndLastRun() {
        NotificationRuleConfig rule = new NotificationRuleConfig();
        rule.setEnabled(true);
        NotificationRuleConfig.Timing timing = new NotificationRuleConfig.Timing();
        timing.setMode("interval");
        timing.setIntervalAmount(1);
        timing.setIntervalUnit("minutes");
        timing.setTimezone("UTC");
        rule.setTiming(timing);
        NotificationRuleConfig.RunState runState = new NotificationRuleConfig.RunState();
        runState.setLastRunAtIso("2026-09-02T06:49:51.458Z");
        rule.setRunState(runState);
        NotificationRuleRegistryService service = new NotificationRuleRegistryService(
                mock(NotificationRuleConfigsRepository.class),
                mock(AdminNotificationSocketSessionRegistry.class),
                mock(MongoTemplate.class),
                mock(AdminTelemetryService.class));

        assertThat(service.nextScheduledRunAtIso(rule, Instant.parse("2026-09-02T06:50:00Z")))
                .isEqualTo("2026-09-02T06:50:00Z");
    }

    @Test
    void disabledRuleHasNoNextScheduledRun() {
        NotificationRuleConfig rule = new NotificationRuleConfig();
        rule.setEnabled(false);
        NotificationRuleRegistryService service = new NotificationRuleRegistryService(
                mock(NotificationRuleConfigsRepository.class),
                mock(AdminNotificationSocketSessionRegistry.class),
                mock(MongoTemplate.class),
                mock(AdminTelemetryService.class));

        assertThat(service.nextScheduledRunAtIso(rule, Instant.parse("2026-09-02T06:50:00Z")))
                .isEmpty();
    }

    @Test
    void successfulRunEmitsOneStartAndOneTerminalEventRegardlessOfProcessedCount() {
        NotificationRuleConfigsRepository repository = mock(NotificationRuleConfigsRepository.class);
        AdminNotificationSocketSessionRegistry socketRegistry = mock(AdminNotificationSocketSessionRegistry.class);
        MongoTemplate mongoTemplate = mock(MongoTemplate.class);
        AdminTelemetryService adminTelemetryService = mock(AdminTelemetryService.class);
        NotificationRuleConfig rule = new NotificationRuleConfig();
        rule.setRuleKey(NotificationRuleRegistryService.RULE_NOTIFICATION_OUTBOX);
        rule.setManualRunEnabled(true);
        when(repository.findByBaseGroupIdAndRuleKey(null, rule.getRuleKey())).thenReturn(Optional.of(rule));
        when(mongoTemplate.findAndModify(
                any(Query.class),
                any(Update.class),
                any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class)))
                .thenReturn(rule);
        NotificationRuleRegistryService service = new NotificationRuleRegistryService(
                repository,
                socketRegistry,
                mongoTemplate,
                adminTelemetryService);

        Instant startedAt = Instant.parse("2026-07-29T10:00:00Z");
        service.beginRun(rule.getRuleKey(), "manual start", "admin-user", startedAt);
        service.recordRun(rule.getRuleKey(), 200, "completed", "done", "admin-user", startedAt);

        verify(adminTelemetryService).record(
                eq("jobs.run.started"),
                eq("jobs"),
                eq(rule.getRuleKey()),
                eq("admin-user"),
                eq(1L),
                org.mockito.ArgumentMatchers.argThat(tags -> "manual".equals(tags.get("trigger"))));
        verify(adminTelemetryService).record(
                eq("jobs.run.completed"),
                eq("jobs"),
                eq(rule.getRuleKey()),
                eq("admin-user"),
                eq(1L),
                org.mockito.ArgumentMatchers.argThat(tags -> "completed".equals(tags.get("status"))
                        && "manual".equals(tags.get("trigger"))
                        && "200".equals(tags.get("processedCount"))
                        && tags.containsKey("durationMillis")));
        verify(adminTelemetryService, times(2)).record(any(), any(), any(), any(), eq(1L), any());
    }

    @Test
    void failedRunEmitsTerminalEventOnlyWhenAtomicUpdateSucceeds() {
        NotificationRuleConfigsRepository repository = mock(NotificationRuleConfigsRepository.class);
        AdminNotificationSocketSessionRegistry socketRegistry = mock(AdminNotificationSocketSessionRegistry.class);
        MongoTemplate mongoTemplate = mock(MongoTemplate.class);
        AdminTelemetryService adminTelemetryService = mock(AdminTelemetryService.class);
        NotificationRuleConfig rule = new NotificationRuleConfig();
        rule.setRuleKey(NotificationRuleRegistryService.RULE_ACCOUNT_PURGE);
        rule.setManualRunEnabled(false);
        when(repository.findByBaseGroupIdAndRuleKey(null, rule.getRuleKey())).thenReturn(Optional.of(rule));
        when(mongoTemplate.findAndModify(
                any(Query.class),
                any(Update.class),
                any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class)))
                .thenReturn(rule, (NotificationRuleConfig) null);
        NotificationRuleRegistryService service = new NotificationRuleRegistryService(
                repository,
                socketRegistry,
                mongoTemplate,
                adminTelemetryService);

        service.recordRun(rule.getRuleKey(), 0, "failed", "boom", "affinity-worker");
        service.recordRun(rule.getRuleKey(), 0, "completed", "stale completion", "affinity-worker");

        verify(adminTelemetryService).record(
                eq("jobs.run.failed"),
                eq("jobs"),
                eq(rule.getRuleKey()),
                eq("affinity-worker"),
                eq(1L),
                org.mockito.ArgumentMatchers.argThat(tags -> "scheduled".equals(tags.get("trigger"))));
        verify(adminTelemetryService, times(1)).record(any(), any(), any(), any(), eq(1L), any());
    }

    private String runHistoryTrigger(
            String ruleKey,
            boolean manualRunEnabled,
            String actorUserId) {
        NotificationRuleConfigsRepository repository =
                mock(NotificationRuleConfigsRepository.class);
        AdminNotificationSocketSessionRegistry socketRegistry =
                mock(AdminNotificationSocketSessionRegistry.class);
        MongoTemplate mongoTemplate = mock(MongoTemplate.class);
        AdminTelemetryService adminTelemetryService = mock(AdminTelemetryService.class);
        NotificationRuleConfig rule = new NotificationRuleConfig();
        rule.setRuleKey(ruleKey);
        rule.setManualRunEnabled(manualRunEnabled);
        when(repository.findByBaseGroupIdAndRuleKey(null, ruleKey)).thenReturn(Optional.of(rule));
        when(mongoTemplate.findAndModify(
                any(Query.class),
                any(Update.class),
                any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class)))
                .thenReturn(rule);
        NotificationRuleRegistryService service =
                new NotificationRuleRegistryService(
                        repository,
                        socketRegistry,
                        mongoTemplate,
                        adminTelemetryService);

        service.recordRun(
                ruleKey,
                1,
                "completed",
                "test",
                actorUserId,
                Instant.parse("2026-07-29T10:00:00Z"));

        ArgumentCaptor<Update> updateCaptor = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).findAndModify(
                any(Query.class),
                updateCaptor.capture(),
                any(FindAndModifyOptions.class),
                eq(NotificationRuleConfig.class));
        Document push = updateCaptor.getValue().getUpdateObject().get(
                "$push",
                Document.class);
        Update.Modifiers history = (Update.Modifiers) push.get("runHistory");
        Object[] entries = (Object[]) history.getModifiers().stream()
                .filter(modifier -> "$each".equals(modifier.getKey()))
                .findFirst()
                .orElseThrow()
                .getValue();
        Object entry = entries[0];
        if (entry instanceof Document document) {
            return document.getString("trigger");
        }
        return ((NotificationRuleConfig.RunHistoryEntry) entry).getTrigger();
    }
}
