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
import type { ResolvedAlert, Severity, SignalRow } from '../types';
import type { PersistedState } from './model';
/**
 * Apply a level switch write.
 *
 * `On` while already on changes nothing that is sent, but restarts the alert's
 * resolve timer. Turning the last level off cancels the timer. Returns true
 * when anything changed and the state should be persisted.
 */
export declare function applyLevelWrite(state: PersistedState, alert: ResolvedAlert, write: {
    severity: Severity;
    on: boolean;
    at: number;
}): boolean;
/** True while any level of the alert is on. */
export declare function isAnyLevelOn(state: PersistedState, alert: ResolvedAlert): boolean;
/**
 * Turn off every level of every alert whose resolve timer has passed.
 *
 * A deadline that passed while Homebridge was down fires on the first call.
 * Returns the alerts that expired, for logging.
 */
export declare function expireResolveTimers(state: PersistedState, alerts: readonly ResolvedAlert[], now: number): ResolvedAlert[];
/**
 * Turn maintenance on or off. Returns true when it changed.
 *
 * Repeating `On` does not extend the window: an automation that fires every
 * hour must not be able to keep paging switched off forever.
 */
export declare function applyMaintenance(state: PersistedState, write: {
    on: boolean;
    at: number;
    maxMinutes: number;
}): boolean;
/**
 * Drop a resolve timer whose alert is now set to never resolve.
 *
 * The deadline was saved when a level turned on. Setting
 * `resolveAfterMinutes` to `0` means that deadline should not fire, and the
 * switches stay as they are. Returns the alerts whose timers were cleared.
 */
export declare function cancelDisabledResolveTimers(state: PersistedState, alerts: readonly ResolvedAlert[]): ResolvedAlert[];
/** The soonest resolve or maintenance deadline, or undefined when none is set. */
export declare function nextDeadline(state: PersistedState, alerts: readonly ResolvedAlert[]): number | undefined;
/** The deadlines that were set since the host booted, and so by the clock as it was then. */
export interface OwnDeadlines {
    /** Alert ids. */
    alerts: Set<string>;
    maintenance: boolean;
}
/**
 * Move the deadlines that were set since the host booted by a correction of the
 * clock, so each still lasts as long as it was meant to. One from before that
 * was set by a clock that was right, so it stays. Returns true when any moved.
 */
export declare function shiftDeadlines(state: PersistedState, own: OwnDeadlines, byMs: number): boolean;
/** Inputs to {@link applyRows}. */
export interface RowsUpdate {
    rows: readonly SignalRow[];
    /** False when the read hit its cap, so an absent row may simply be unread. */
    complete: boolean;
    allowed: readonly string[];
    /** Signals that have a switch, by `<plugin>/<signal>`. */
    switches: ReadonlySet<string>;
    now: number;
    /** True when the store is not the file that `rowsSeen` was read from. */
    isNewStore?: boolean;
}
/** Result of {@link applyRows}. */
export interface RowsResult {
    /** Rows whose `active` or `severity` changed, by `<plugin>/<signal>`. */
    changed: string[];
    /** True when anything at all was written, including a summary. */
    dirty: boolean;
    /**
     * Changed rows whose `updated_at` was not a plausible time in Unix
     * milliseconds, by `<plugin>/<signal>`. Their change is timed by the clock.
     */
    timeOutOfRange: string[];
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
export declare function applyRows(state: PersistedState, update: RowsUpdate): RowsResult;
/**
 * The plugins that have not written an active row again since the store file was
 * lost, each with how long it has been waited for. For several rows, that is the
 * shortest time.
 */
export declare function pluginsWithUnwrittenRows(state: PersistedState): Map<string, number>;
/** Count more time as waited for a plugin's lost rows. */
export declare function addWaitedTime(state: PersistedState, plugin: string, ms: number): void;
/**
 * Stop waiting for a plugin to write its lost rows again, and count them as
 * cleared. Returns them by `<plugin>/<signal>`.
 */
export declare function clearUnwrittenRows(state: PersistedState, plugin: string, update: Pick<RowsUpdate, 'switches' | 'now'>): string[];
/** A person set a signal switch. Returns true when it changed. */
export declare function applySignalSwitchWrite(state: PersistedState, refKey: string, write: {
    on: boolean;
    at: number;
}): boolean;
/**
 * The store was read. What a person set before that is now older than any new
 * change of a row. Returns true when that was news for a switch.
 */
export declare function markSwitchesRead(state: PersistedState): boolean;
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
export declare function pruneLevels(state: PersistedState, alerts: readonly ResolvedAlert[], heldIds: readonly string[]): boolean;
/**
 * Drop remembered rows from plugins that are no longer allowed, and switch
 * state for signals that no longer have a switch.
 *
 * Delivered records stay, so the reconciler still resolves anything that was
 * open. Only the memory of the row or switch goes. A held signal or held
 * switch keeps both, because its settings could not be read and nobody chose
 * to remove it.
 */
export declare function pruneSignals(state: PersistedState, keep: {
    allowed: readonly string[];
    switches: ReadonlySet<string>;
    held: (refKey: string) => boolean;
}): boolean;
/**
 * Note that an alert may be open from now on, just before its trigger is sent.
 *
 * Without the note, a trigger that PagerDuty took but whose answer was lost
 * leaves nothing to resolve when the alert closes, and the incident stays open.
 * An existing record already owes that resolve, so it is left alone. Returns
 * true when the note was written.
 */
export declare function markMaybeOpen(state: PersistedState, trigger: {
    key: string;
    dedupKey: string;
}, at: number): boolean;
/**
 * Handle a changed routing key.
 *
 * PagerDuty drops a resolve sent on a different key, so alerts opened on the
 * old key cannot be closed from here. Their records are cleared, and the
 * reconciler triggers whatever is still active on the new key. Returns the
 * target keys that were orphaned, for the warning: those PagerDuty confirmed
 * open, and those that only may be.
 */
export declare function applyKeyChange(state: PersistedState, fingerprint: string): {
    open: string[];
    maybeOpen: string[];
};
