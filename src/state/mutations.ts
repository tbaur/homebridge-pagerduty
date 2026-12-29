/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Every change to persisted state, as functions of the state and
 * the time.
 *
 * Kept free of timers and I/O so each rule is tested by calling it. The
 * controller decides when to call these and persists the result.
 */

import { MAX_SIGNAL_TIME_AGE_MS, SIGNAL_TIME_SKEW_MS } from '../settings'
import { pluginOf } from '../signals/config'
import { signalRefKey } from '../signals/schema'
import type { ResolvedAlert, Severity, SignalRow } from '../types'
import type { PersistedState, RowSeen } from './model'
import { acceptedRecord, isSignalSwitchOn, levelKey, sweptRecord } from './model'

const MINUTE_MS = 60_000

/**
 * Apply a level switch write.
 *
 * `On` while already on changes nothing that is sent, but restarts the alert's
 * resolve timer. Turning the last level off cancels the timer. Returns true
 * when anything changed and the state should be persisted.
 */
export function applyLevelWrite(
  state: PersistedState,
  alert: ResolvedAlert,
  write: { severity: Severity; on: boolean; at: number },
): boolean {
  const key = levelKey(alert.id, write.severity)
  const wasOn = state.levels[key]?.on === true
  let changed = false
  if (write.on !== wasOn) {
    state.levels[key] = { on: write.on, changedAt: write.at }
    changed = true
  }
  if (write.on && alert.resolveAfterMinutes > 0) {
    state.alerts[alert.id] = { resolveAt: write.at + alert.resolveAfterMinutes * MINUTE_MS }
    changed = true
  } else if (!write.on && !isAnyLevelOn(state, alert) && (state.alerts[alert.id]?.resolveAt ?? null) !== null) {
    state.alerts[alert.id] = { resolveAt: null }
    changed = true
  }
  return changed
}

/** True while any level of the alert is on. */
export function isAnyLevelOn(state: PersistedState, alert: ResolvedAlert): boolean {
  return alert.levels.some((level) => state.levels[levelKey(alert.id, level.severity)]?.on === true)
}

/**
 * Turn off every level of every alert whose resolve timer has passed.
 *
 * A deadline that passed while Homebridge was down fires on the first call.
 * Returns the alerts that expired, for logging.
 */
export function expireResolveTimers(
  state: PersistedState,
  alerts: readonly ResolvedAlert[],
  now: number,
): ResolvedAlert[] {
  const expired: ResolvedAlert[] = []
  for (const alert of alerts) {
    const resolveAt = state.alerts[alert.id]?.resolveAt ?? null
    if (resolveAt === null || resolveAt > now) {
      continue
    }
    for (const level of alert.levels) {
      applyLevelWrite(state, alert, { severity: level.severity, on: false, at: now })
    }
    state.alerts[alert.id] = { resolveAt: null }
    expired.push(alert)
  }
  return expired
}

/**
 * Turn maintenance on or off. Returns true when it changed.
 *
 * Repeating `On` does not extend the window: an automation that fires every
 * hour must not be able to keep paging switched off forever.
 */
export function applyMaintenance(
  state: PersistedState,
  write: { on: boolean; at: number; maxMinutes: number },
): boolean {
  if (write.on === state.maintenance.on) {
    return false
  }
  state.maintenance = write.on
    ? { on: true, since: write.at, until: write.at + write.maxMinutes * MINUTE_MS }
    : { on: false, since: null, until: null }
  return true
}

/**
 * Drop a resolve timer whose alert is now set to never resolve.
 *
 * The deadline was saved when a level turned on. Setting
 * `resolveAfterMinutes` to `0` means that deadline should not fire, and the
 * switches stay as they are. Returns the alerts whose timers were cleared.
 */
export function cancelDisabledResolveTimers(
  state: PersistedState,
  alerts: readonly ResolvedAlert[],
): ResolvedAlert[] {
  const cancelled: ResolvedAlert[] = []
  for (const alert of alerts) {
    if (alert.resolveAfterMinutes > 0 || (state.alerts[alert.id]?.resolveAt ?? null) === null) {
      continue
    }
    state.alerts[alert.id] = { resolveAt: null }
    cancelled.push(alert)
  }
  return cancelled
}

/** The soonest resolve or maintenance deadline, or undefined when none is set. */
export function nextDeadline(state: PersistedState, alerts: readonly ResolvedAlert[]): number | undefined {
  const deadlines: number[] = []
  for (const alert of alerts) {
    const resolveAt = state.alerts[alert.id]?.resolveAt ?? null
    if (resolveAt !== null) {
      deadlines.push(resolveAt)
    }
  }
  if (state.maintenance.on && state.maintenance.until !== null) {
    deadlines.push(state.maintenance.until)
  }
  return deadlines.length > 0 ? Math.min(...deadlines) : undefined
}

/** The deadlines that were set since the host booted, and so by the clock as it was then. */
export interface OwnDeadlines {
  /** Alert ids. */
  alerts: Set<string>
  maintenance: boolean
}

/**
 * Move the deadlines that were set since the host booted by a correction of the
 * clock, so each still lasts as long as it was meant to. One from before that
 * was set by a clock that was right, so it stays. Returns true when any moved.
 */
export function shiftDeadlines(state: PersistedState, own: OwnDeadlines, byMs: number): boolean {
  let changed = false
  for (const id of own.alerts) {
    const resolveAt = state.alerts[id]?.resolveAt ?? null
    if (resolveAt !== null) {
      state.alerts[id] = { resolveAt: resolveAt + byMs }
      changed = true
    }
  }
  if (own.maintenance && state.maintenance.until !== null) {
    state.maintenance.until += byMs
    changed = true
  }
  return changed
}

/** Inputs to {@link applyRows}. */
export interface RowsUpdate {
  rows: readonly SignalRow[]
  /** False when the read hit its cap, so an absent row may simply be unread. */
  complete: boolean
  allowed: readonly string[]
  /** Signals that have a switch, by `<plugin>/<signal>`. */
  switches: ReadonlySet<string>
  now: number
  /** True when the store is not the file that `rowsSeen` was read from. */
  isNewStore?: boolean
}

/** Result of {@link applyRows}. */
export interface RowsResult {
  /** Rows whose `active` or `severity` changed, by `<plugin>/<signal>`. */
  changed: string[]
  /** True when anything at all was written, including a summary. */
  dirty: boolean
  /**
   * Changed rows whose `updated_at` was not a plausible time in Unix
   * milliseconds, by `<plugin>/<signal>`. Their change is timed by the clock.
   */
  timeOutOfRange: string[]
}

/**
 * Fold a successful read of the signal store into state.
 *
 * A row changes only when `active` or `severity` changes; an `updated_at`
 * change alone is not a change. A summary change is dirty without being a
 * row change, so the switch stays and the caller can send the new title.
 * A changed row sets its signal's switch unless a person set the switch after
 * the row changed: the later change wins, by when it happened, not by when it
 * was read. Once the store has been read after a person set the switch (see
 * {@link markSwitchesRead}), every new change of a row is the later one, also
 * when a clock that was wrong says otherwise.
 *
 * A row that has gone counts as cleared, but only after a read that is known to
 * be complete, and only if it was in this store file before. When the file was
 * lost, its rows are gone without any condition having cleared, so each keeps
 * its last value until its plugin writes it again, or until
 * {@link clearUnwrittenRows}. The same goes when an older copy of the file is
 * put back: what a row in it says is older than what was read last.
 */
export function applyRows(state: PersistedState, update: RowsUpdate): RowsResult {
  const result: RowsResult = { changed: [], dirty: false, timeOutOfRange: [] }
  const present = new Set<string>()
  for (const row of update.rows) {
    if (!update.allowed.includes(row.plugin)) {
      continue
    }
    const key = signalRefKey(row)
    const previous = state.rowsSeen[key]
    const changedAt = changeTime(row.updatedAt, update.now)
    const isOld = previous !== undefined && isOldCopy(state, { previous, at: changedAt.at, now: update.now })
    if (isOld && row.active !== previous.active) {
      continue
    }
    present.add(key)
    if (previous?.unwritten === true) {
      delete previous.unwritten
      delete previous.waitedMs
      result.dirty = true
    }
    if (previous !== undefined && (isOld || (previous.active === row.active && previous.severity === row.severity))) {
      if (!isOld && previous.summary !== row.summary) {
        previous.summary = row.summary
        result.dirty = true
      }
      continue
    }
    if (changedAt.outOfRange) {
      result.timeOutOfRange.push(key)
    }
    state.rowsSeen[key] = { active: row.active, severity: row.severity, summary: row.summary, changedAt: changedAt.at }
    driveSwitch({ state, update, key, on: row.active, at: changedAt.at })
    result.changed.push(key)
    result.dirty = true
  }
  if (update.complete) {
    if (update.isNewStore === true) {
      keepMissingRows(state, present, result)
    }
    clearMissingRows(state, update, present, result)
  }
  return result
}

/**
 * When a row change happened. `updated_at` when it is a plausible time, and
 * otherwise the time it was read.
 *
 * A future time is the clock. So is one more than {@link MAX_SIGNAL_TIME_AGE_MS}
 * old, which is what a writer that stores seconds produces. Kept, such a time
 * would be older than any switch a person flipped, and the row could never set
 * that switch again.
 */
function changeTime(updatedAt: number, now: number): { at: number; outOfRange: boolean } {
  const tooOld = updatedAt <= 0 || updatedAt < now - MAX_SIGNAL_TIME_AGE_MS
  if (tooOld || updatedAt > now) {
    return { at: now, outOfRange: tooOld || updatedAt > now + SIGNAL_TIME_SKEW_MS }
  }
  return { at: updatedAt, outOfRange: false }
}

/**
 * True when a change came before another one. While the clock says that the
 * other one is still to come, the clock was wrong for one of them, so their
 * times prove nothing.
 */
function isKnownOlder(at: number, other: number, now: number): boolean {
  return at < other && other <= now
}

/**
 * True for a row that was in the store file before it replaced another one, and
 * that is older than a change that was already read. Its plugin has not written
 * it since, so it is no news.
 */
function isOldCopy(state: PersistedState, input: { previous: RowSeen; at: number; now: number }): boolean {
  const since = state.signalStore?.since
  return since !== undefined && input.at < since && isKnownOlder(input.at, input.previous.changedAt, input.now)
}

/**
 * Mark each active row that the new store file does not have, so its absence is
 * not read as a clear. That includes the rows of a held plugin, which are not
 * read: once its setting is fixed, one that is in the file loses the mark. A
 * row that was marked before keeps the time it has been waited for.
 */
function keepMissingRows(state: PersistedState, present: ReadonlySet<string>, result: RowsResult): void {
  for (const [key, seen] of Object.entries(state.rowsSeen)) {
    if (seen.active && !present.has(key) && seen.unwritten !== true) {
      seen.unwritten = true
      seen.waitedMs = 0
      result.dirty = true
    }
  }
}

function clearMissingRows(
  state: PersistedState,
  update: RowsUpdate,
  present: ReadonlySet<string>,
  result: RowsResult,
): void {
  for (const [key, seen] of Object.entries(state.rowsSeen)) {
    if (present.has(key) || !seen.active || seen.unwritten === true || !update.allowed.includes(pluginOf(key))) {
      continue
    }
    clearRow(state, update, key, seen)
    result.changed.push(key)
    result.dirty = true
  }
}

/**
 * The plugins that have not written an active row again since the store file was
 * lost, each with how long it has been waited for. For several rows, that is the
 * shortest time.
 */
export function pluginsWithUnwrittenRows(state: PersistedState): Map<string, number> {
  const plugins = new Map<string, number>()
  for (const [key, seen] of Object.entries(state.rowsSeen)) {
    if (seen.unwritten === true) {
      const plugin = pluginOf(key)
      const waitedMs = seen.waitedMs ?? 0
      plugins.set(plugin, Math.min(plugins.get(plugin) ?? waitedMs, waitedMs))
    }
  }
  return plugins
}

/** Count more time as waited for a plugin's lost rows. */
export function addWaitedTime(state: PersistedState, plugin: string, ms: number): void {
  for (const [key, seen] of Object.entries(state.rowsSeen)) {
    if (seen.unwritten === true && pluginOf(key) === plugin) {
      seen.waitedMs = (seen.waitedMs ?? 0) + ms
    }
  }
}

/**
 * Stop waiting for a plugin to write its lost rows again, and count them as
 * cleared. Returns them by `<plugin>/<signal>`.
 */
export function clearUnwrittenRows(
  state: PersistedState,
  plugin: string,
  update: Pick<RowsUpdate, 'switches' | 'now'>,
): string[] {
  const cleared: string[] = []
  for (const [key, seen] of Object.entries(state.rowsSeen)) {
    if (seen.unwritten === true && pluginOf(key) === plugin) {
      clearRow(state, update, key, seen)
      cleared.push(key)
    }
  }
  return cleared
}

function clearRow(state: PersistedState, update: Pick<RowsUpdate, 'switches' | 'now'>, key: string, seen: RowSeen): void {
  state.rowsSeen[key] = { active: false, severity: seen.severity, summary: seen.summary, changedAt: update.now }
  driveSwitch({ state, update, key, on: false, at: update.now })
}

function driveSwitch(input: { state: PersistedState; update: Pick<RowsUpdate, 'switches' | 'now'>; key: string; on: boolean; at: number }): void {
  if (!input.update.switches.has(input.key)) {
    return
  }
  const current = input.state.switches[input.key]
  if (current?.unread === true && isKnownOlder(input.at, current.changedAt, input.update.now)) {
    return
  }
  input.state.switches[input.key] = { on: input.on, changedAt: input.at }
}

/** A person set a signal switch. Returns true when it changed. */
export function applySignalSwitchWrite(state: PersistedState, refKey: string, write: { on: boolean; at: number }): boolean {
  if (isSignalSwitchOn(state, refKey) === write.on) {
    return false
  }
  state.switches[refKey] = { on: write.on, changedAt: write.at, unread: true }
  return true
}

/**
 * The store was read. What a person set before that is now older than any new
 * change of a row. Returns true when that was news for a switch.
 */
export function markSwitchesRead(state: PersistedState): boolean {
  let changed = false
  for (const current of Object.values(state.switches)) {
    if (current.unread === true) {
      delete current.unread
      changed = true
    }
  }
  return changed
}

/**
 * Drop level state that no configured level owns.
 *
 * A level removed from an alert, or one whose severity changed, leaves its
 * last state behind. Kept, a level that was on would come back on by itself
 * when the level is added again, and page with nobody touching a switch. A
 * held alert keeps every level, because its levels could not be read. A
 * resolve timer whose alert has no level left on is cleared too. Returns true
 * when anything was dropped.
 */
export function pruneLevels(
  state: PersistedState,
  alerts: readonly ResolvedAlert[],
  heldIds: readonly string[],
): boolean {
  const configured = new Set(alerts.flatMap((alert) => alert.levels.map((level) => levelKey(alert.id, level.severity))))
  let changed = false
  for (const key of Object.keys(state.levels)) {
    if (!configured.has(key) && !heldIds.includes(key.slice(0, key.lastIndexOf(':')))) {
      delete state.levels[key]
      changed = true
    }
  }
  // A timer started by a level that is gone has nothing left to turn off.
  for (const alert of alerts) {
    if ((state.alerts[alert.id]?.resolveAt ?? null) !== null && !isAnyLevelOn(state, alert)) {
      state.alerts[alert.id] = { resolveAt: null }
      changed = true
    }
  }
  return changed
}

/**
 * Drop remembered rows from plugins that are no longer allowed, and switch
 * state for signals that no longer have a switch.
 *
 * Delivered records stay, so the reconciler still resolves anything that was
 * open. Only the memory of the row or switch goes. A held signal or held
 * switch keeps both, because its settings could not be read and nobody chose
 * to remove it.
 */
export function pruneSignals(
  state: PersistedState,
  keep: { allowed: readonly string[]; switches: ReadonlySet<string>; held: (refKey: string) => boolean },
): boolean {
  let changed = false
  for (const key of Object.keys(state.rowsSeen)) {
    if (!keep.allowed.includes(key.slice(0, key.lastIndexOf('/'))) && !keep.held(key)) {
      delete state.rowsSeen[key]
      changed = true
    }
  }
  for (const key of Object.keys(state.switches)) {
    if (!keep.switches.has(key) && !keep.held(key)) {
      delete state.switches[key]
      changed = true
    }
  }
  return changed
}

/**
 * Note that an alert may be open from now on, just before its trigger is sent.
 *
 * Without the note, a trigger that PagerDuty took but whose answer was lost
 * leaves nothing to resolve when the alert closes, and the incident stays open.
 * An existing record already owes that resolve, so it is left alone. Returns
 * true when the note was written.
 */
export function markMaybeOpen(state: PersistedState, trigger: { key: string; dedupKey: string }, at: number): boolean {
  if (state.delivered[trigger.key] !== undefined) {
    return false
  }
  state.delivered[trigger.key] = sweptRecord(trigger.dedupKey, at)
  return true
}

/**
 * Handle a changed routing key.
 *
 * PagerDuty drops a resolve sent on a different key, so alerts opened on the
 * old key cannot be closed from here. Their records are cleared, and the
 * reconciler triggers whatever is still active on the new key. Returns the
 * target keys that were orphaned, for the warning: those PagerDuty confirmed
 * open, and those that only may be.
 */
export function applyKeyChange(state: PersistedState, fingerprint: string): { open: string[]; maybeOpen: string[] } {
  const orphaned: { open: string[]; maybeOpen: string[] } = { open: [], maybeOpen: [] }
  if (state.routingKeyFingerprint === fingerprint) {
    return orphaned
  }
  if (state.routingKeyFingerprint !== null) {
    for (const [key, record] of Object.entries(state.delivered)) {
      orphaned[acceptedRecord(record) === undefined ? 'maybeOpen' : 'open'].push(key)
    }
    state.delivered = {}
  }
  state.rejected = {}
  state.routingKeyFingerprint = fingerprint
  return orphaned
}
