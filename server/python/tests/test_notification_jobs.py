import asyncio
import unittest
from datetime import datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, mock_open, patch

from base.domain.notifications import jobs as scheduler
from base.domain.notifications.jobs import tick
from base.domain.notifications.schedule import scheduled_due


class NotificationJobsTest(unittest.IsolatedAsyncioTestCase):
    def test_calendar_boundaries(self):
        for zone, unit, last, expected in [
            ("UTC", "seconds", "2026-01-01T23:59:59Z", "2026-01-02T00:00:00Z"),
            ("UTC", "hours", "2026-01-01T23:05:07Z", "2026-01-02T00:05:07Z"),
            ("UTC", "weeks", "2026-01-31T08:05:00Z", "2026-02-07T08:05:00Z"),
            ("UTC", "years", "2024-02-29T08:05:00Z", "2025-02-28T08:05:00Z"),
            ("UTC", "minutes", "2026-09-02T06:49:51.458Z", "2026-09-02T06:50:00Z"),
            ("Europe/Budapest", "days", "2026-03-28T08:00:00Z", "2026-03-29T07:00:00Z"),
            ("Europe/Budapest", "days", "2026-03-28T01:30:00Z", "2026-03-29T01:30:00Z"),
            ("Europe/Budapest", "days", "2026-10-24T00:30:00Z", "2026-10-25T00:30:00Z"),
            ("UTC", "months", "2026-01-31T02:00:00Z", "2026-02-28T02:00:00Z"),
        ]:
            at = datetime.fromisoformat(expected)
            rule = dict(timing=dict(mode="interval", time="00:00", timezone=zone, intervalAmount=1,
                                    intervalUnit=unit, intervalSeconds=13), runState=dict(lastRunAtIso=last))
            self.assertFalse(scheduled_due(rule, at - timedelta(microseconds=1)), unit)
            self.assertTrue(scheduled_due(rule, at), unit)

    def test_autumn_overlap_preserves_previous_offset(self):
        timing = dict(mode="interval", time="00:00", timezone="Europe/Bratislava", intervalUnit="weeks", intervalAmount=52)
        rule = dict(timing=timing, runState=dict(lastRunAtIso="2025-10-26T01:30:00Z"))
        self.assertFalse(scheduled_due(rule, datetime.fromisoformat("2026-10-25T00:30:00Z")))
        self.assertTrue(scheduled_due(rule, datetime.fromisoformat("2026-10-25T01:30:00Z")))

    def test_interval_defaults_and_invalid_clocks(self):
        at = datetime.fromisoformat("2026-09-02T06:50:00Z")

        def due(**timing):
            return scheduled_due(dict(timing=dict(mode="interval", **timing),
                                      runState=dict(lastRunAtIso="2026-09-02T06:49:51Z")), at)
        self.assertTrue(due(time="06:50", intervalSeconds=60))
        self.assertTrue(due(time="00:00", intervalMinutes=1))
        self.assertTrue(due(time="00:00", intervalAmount=1, intervalUnit="unknown", intervalSeconds=9))
        self.assertFalse(due(time="00:00"))
        self.assertFalse(due(time="00:00", timezone="Bad/Zone"))
        self.assertFalse(due(time="25:00"))
        self.assertFalse(due(intervalSeconds=1))
        self.assertTrue(scheduled_due(dict(timing=dict(mode="interval", time="00:00")), at))
        self.assertFalse(scheduled_due(dict(timing=dict(mode="manual")), at))

    def test_slots_respect_import_reactivation_and_completion(self):
        at = datetime.fromisoformat("2026-12-30T03:00:00Z")
        state = dict(scheduleStartsAtIso="")
        slot = dict(frequency="weekly", dayOfWeek=3, time="03:00")
        rule = dict(scheduleSlots=[None, dict(enabled=False), dict(time="99:99"), slot], runState=state)
        self.assertFalse(scheduled_due(rule, at))
        state["scheduleStartsAtIso"] = "2026-12-29T03:00:00Z"
        self.assertFalse(scheduled_due(rule, at - timedelta(seconds=1)))
        self.assertTrue(scheduled_due(rule, at))
        state["lastRunAtIso"] = at.isoformat()
        self.assertFalse(scheduled_due(rule, at + timedelta(hours=1)))
        self.assertTrue(scheduled_due(rule, at + timedelta(days=7)))
        state["scheduleStartsAtIso"] = "2027-01-07T03:00:00Z"
        self.assertFalse(scheduled_due(rule, at + timedelta(days=9)))

    def test_slot_calendar_and_annual_timing(self):
        at = datetime.fromisoformat("2026-03-01T02:00:00Z")
        state = dict(lastRunAtIso="2026-02-27T23:59:59Z")
        for freq, day, expected in [
            ("one-time", "2026-02-30", False), ("one-time", "2026-02-28", True),
            ("one-time", "2026-03-02", False), ("bi-weekly", "2026-02-28", True),
            ("bi-weekly", "2026-02-21", False), ("yearly", "2024-02-29", True),
            ("yearly", "2025-03-02", False), ("monthly", "2026-01-31", True),
            ("monthly", "2026-01-01", False), ("daily", "", True)
        ]:
            slot = dict(frequency=freq, date=day, dayOfWeek=6, time="03:00")
            self.assertEqual(scheduled_due(dict(runState=state, scheduleSlots=[slot]), at), expected, freq)
        self.assertTrue(scheduled_due(dict(runState=state, timing=dict(time="02:00")), at))
        annual = dict(mode="yearly", month=2, dayOfMonth=29)
        self.assertTrue(scheduled_due(dict(timing=annual, runState=state), at))
        self.assertFalse(scheduled_due(dict(timing=annual, runState=dict(lastRunAtIso=at.isoformat())), at))

    async def test_only_claimed_jobs_run_and_finish_under_their_own_lease(self):
        db = MagicMock()
        jobs = db.notificationRuleConfigs
        rule = dict(_id=1, ruleKey="test", timing=dict(mode="interval", time="00:00"))
        jobs.find.return_value.__aiter__.return_value = [
            dict(rule, timing=dict(mode="manual")), dict(rule, ruleKey="integration-webhooks"),
            dict(rule, ruleKey="notification-outbox"), rule, rule, rule,
        ]
        for collection in (db.notificationOutbox, db.integrationWebhookDeliveries):
            collection.find_one = AsyncMock(return_value=None)
        jobs.update_one = AsyncMock(side_effect=[MagicMock(matched_count=n) for n in (0, 1, 1, 1, 1)])
        run = AsyncMock(side_effect=[3, RuntimeError("private")])
        with self.assertLogs("base.domain.notifications.jobs", level="ERROR") as logs:
            await tick(db, True, {"test": run, "notification-outbox": run, "integration-webhooks": run})
        self.assertNotIn("private", str(logs.output))
        self.assertEqual(run.await_count, 2)
        where, fields = jobs.find.call_args.args
        self.assertTrue(where["enabled"])
        self.assertEqual(fields["runState.scheduleStartsAtIso"], 1)
        self.assertEqual(fields["scheduleSlots"], 1)
        calls = jobs.update_one.await_args_list
        for index, status, count in [(2, "completed", 3), (4, "failed", 0)]:
            guard, update = calls[index].args
            self.assertEqual(guard["runState.startedAtIso"], calls[index - 1].args[1]["$set"]["runState.startedAtIso"])
            self.assertEqual(update["$set"]["runState.lastRunStatus"], status)
            self.assertEqual(update["$set"]["runState.lastRunCount"], count)

    async def test_scheduler_retries_the_lease_and_scopes_integrations_to_one_database(self):
        app = MagicMock()
        real, demo = app.state.real, app.state.demo
        app.state.catalogs = [real, demo]
        app.state.release_check = AsyncMock(side_effect=RuntimeError("private"))
        handlers = {"integration-webhooks": AsyncMock(), "work": AsyncMock()}
        for realm in (True, False):
            with (
                patch.object(scheduler, "open", mock_open()),
                patch.object(scheduler, "fcntl") as locks,
                patch.object(scheduler, "time") as clock,
                patch.object(scheduler, "demo_realm", realm),
                patch.object(scheduler, "asyncio") as loop,
                patch.object(scheduler, "tick", new_callable=AsyncMock) as run,
                self.assertLogs(scheduler.log, level="WARNING") as logs,
            ):
                locks.flock.side_effect = [BlockingIOError(), None]
                clock.monotonic.side_effect = [0, 121, 122, 123]
                loop.sleep = AsyncMock(side_effect=[None, None, asyncio.CancelledError()])
                run.side_effect = [RuntimeError("private"), None, None, None]
                with self.assertRaises(asyncio.CancelledError):
                    await scheduler.schedule(app, handlers)
                self.assertEqual([call.args[0] for call in loop.sleep.await_args_list], [10, 1, 1])
                self.assertEqual(len(logs.output), 2)
                self.assertNotIn("private", str(logs.output))
                for i, db in enumerate((real, demo)):
                    target, is_demo, jobs = run.await_args_list[i].args
                    self.assertIs(target, db)
                    self.assertEqual(is_demo, bool(i))
                    self.assertEqual("integration-webhooks" in jobs, realm == is_demo)
        self.assertEqual(app.state.release_check.await_count, 2)
