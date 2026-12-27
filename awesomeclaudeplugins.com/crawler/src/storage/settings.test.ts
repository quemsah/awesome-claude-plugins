import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import { initializeSchema } from './schema.js'
import {
  deleteRunScopedSettings,
  deleteScheduleAlertSettings,
  getSetting,
  LAST_PUBLISHED_AT_SETTING,
  LAST_PUBLISHED_RUN_ID_SETTING,
  readRunRateMetricsSetting,
  runRateMetricsSettingKey,
  scheduleAlertSettingKey,
  setSetting,
} from './settings.js'

const databases: Database[] = []

function database(): Database {
  const db = new Database(':memory:')
  initializeSchema(db)
  databases.push(db)
  return db
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close(true)
})

describe('settings storage', () => {
  it('reads and upserts settings values', () => {
    const db = database()
    expect(getSetting(db, 'missing')).toBeNull()
    setSetting(db, 'example', 'first')
    setSetting(db, 'example', 'second')
    expect(getSetting(db, 'example')).toBe('second')
    expect(LAST_PUBLISHED_RUN_ID_SETTING).toBe('last_published_run_id')
    expect(LAST_PUBLISHED_AT_SETTING).toBe('last_published_at')
  })

  it('builds typed run-scoped setting keys and reads rate metrics', () => {
    const db = database()
    expect(runRateMetricsSettingKey('run-1')).toBe('run_rate_metrics_run-1')
    expect(scheduleAlertSettingKey('active_run', 'run-1')).toBe('schedule_alert_active_run_run-1')
    expect(scheduleAlertSettingKey('publication_locked', 'run-1')).toBe('schedule_alert_publication_locked_run-1')
    expect(readRunRateMetricsSetting(db, 'run-1')).toBeNull()
    setSetting(db, 'run_rate_metrics_run-1', '{"requests":1}')
    expect(readRunRateMetricsSetting(db, 'run-1')).toBe('{"requests":1}')
    expect(readRunRateMetricsSetting(db, 'run-2')).toBeNull()
  })

  it('deletes only schedule alert settings for the exact run', () => {
    const db = database()
    setSetting(db, 'schedule_alert_active_run_old', 'sent')
    setSetting(db, 'schedule_alert_publication_locked_old', 'sent')
    setSetting(db, 'schedule_alert_active_run_recent_old', 'sent')
    setSetting(db, 'schedule_alert_publication_locked_recent_old', 'sent')
    setSetting(db, 'run_rate_metrics_old', '{}')
    setSetting(db, 'run_report_old', '{}')

    expect(deleteScheduleAlertSettings(db, 'old')).toBe(2)
    expect(getSetting(db, 'schedule_alert_active_run_old')).toBeNull()
    expect(getSetting(db, 'schedule_alert_publication_locked_old')).toBeNull()
    expect(getSetting(db, 'schedule_alert_active_run_recent_old')).toBe('sent')
    expect(getSetting(db, 'schedule_alert_publication_locked_recent_old')).toBe('sent')
    expect(getSetting(db, 'run_rate_metrics_old')).toBe('{}')
    expect(getSetting(db, 'run_report_old')).toBe('{}')
  })

  it('deletes rate metrics and schedule alerts for the exact run without touching reports', () => {
    const db = database()
    setSetting(db, 'run_rate_metrics_old', '{}')
    setSetting(db, 'schedule_alert_active_run_old', 'sent')
    setSetting(db, 'schedule_alert_publication_locked_old', 'sent')
    setSetting(db, 'run_report_old', '{}')
    setSetting(db, 'run_rate_metrics_recent_old', '{}')
    setSetting(db, 'last_published_at', '2026-01-01T00:00:00.000Z')

    expect(deleteRunScopedSettings(db, 'old')).toBe(3)
    expect(getSetting(db, 'run_rate_metrics_old')).toBeNull()
    expect(getSetting(db, 'schedule_alert_active_run_old')).toBeNull()
    expect(getSetting(db, 'schedule_alert_publication_locked_old')).toBeNull()
    expect(getSetting(db, 'run_report_old')).toBe('{}')
    expect(getSetting(db, 'run_rate_metrics_recent_old')).toBe('{}')
    expect(getSetting(db, 'last_published_at')).toBe('2026-01-01T00:00:00.000Z')
  })
})
