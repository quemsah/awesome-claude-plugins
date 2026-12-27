import type { Database } from 'bun:sqlite'

export const LAST_PUBLISHED_RUN_ID_SETTING = 'last_published_run_id'
export const LAST_PUBLISHED_AT_SETTING = 'last_published_at'

export type ScheduleAlertCategory = 'active_run' | 'publication_locked'

export function getSetting(db: Database, key: string): string | null {
  return (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null
}

export function setSetting(db: Database, key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

export function runRateMetricsSettingKey(runId: string): string {
  return `run_rate_metrics_${runId}`
}

export function scheduleAlertSettingKey(category: ScheduleAlertCategory, runId: string): string {
  return `schedule_alert_${category}_${runId}`
}

export function readRunRateMetricsSetting(db: Database, runId: string): string | null {
  return getSetting(db, runRateMetricsSettingKey(runId))
}

export function deleteScheduleAlertSettings(db: Database, runId: string): number {
  return db
    .prepare('DELETE FROM settings WHERE key IN (?, ?)')
    .run(scheduleAlertSettingKey('active_run', runId), scheduleAlertSettingKey('publication_locked', runId)).changes
}

/** Deletes per-run metrics and schedule-alert checkpoints. Run reports remain owned by runReports.ts. */
export function deleteRunScopedSettings(db: Database, runId: string): number {
  return db
    .prepare('DELETE FROM settings WHERE key IN (?, ?, ?)')
    .run(
      runRateMetricsSettingKey(runId),
      scheduleAlertSettingKey('active_run', runId),
      scheduleAlertSettingKey('publication_locked', runId),
    ).changes
}
