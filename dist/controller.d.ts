/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The alert controller: state, persistence, timers, the signal
 * poll and the sender, wired together.
 *
 * Every rule lives elsewhere: in `state/mutations.ts` (what a change does),
 * `state/desired.ts` and `state/reconcile.ts` (what must be sent), and
 * `delivery/sender.ts` (how). This file decides *when* each runs, persists the
 * result, and tells the platform that HomeKit should be refreshed.
 */
import { type JsonPost } from './delivery/http';
import { type PollResult } from './signals/reader';
import { StateStore } from './state/store';
import type { CatalogEntry, DeliveryGauges, PluginLogger, ResolvedConfig, Severity, SignalRef } from './types';
import type { InterruptibleSleep } from './utils/timing';
/** The reader surface the controller uses. A stand-in in tests. */
export interface SignalReaderLike {
    create(): void;
    poll(): PollResult;
    close(): void;
}
/** Construction options for {@link AlertController}. */
export interface ControllerOptions {
    config: ResolvedConfig;
    log: PluginLogger;
    /** The Homebridge storage directory. Files go in its {@link DATA_DIR_NAME} subdirectory. */
    storageDir: string;
    pluginVersion: string;
    post?: JsonPost;
    now?: () => number;
    random?: () => number;
    sleep?: (ms: number) => InterruptibleSleep;
    store?: StateStore;
    createReader?: (path: string, allowed: readonly string[]) => SignalReaderLike;
    onRequest?: (durationMs: number, ok: boolean) => void;
}
/** Owns desired and delivered state and keeps PagerDuty in line with it. */
export declare class AlertController {
    private readonly options;
    private readonly config;
    private readonly log;
    private readonly now;
    private readonly store;
    private readonly sender;
    private readonly health;
    private readonly alertsById;
    private readonly allowed;
    /** Signals with a switch, by `<plugin>/<signal>`. */
    private readonly switches;
    private readonly listeners;
    private readonly catalogListeners;
    private readonly abort;
    private readonly knownForeignWriters;
    /** Plugins already named for writing an `updated_at` that is not Unix milliseconds. */
    private readonly knownBadClocks;
    /** When each target's recent triggers were accepted, oldest first. In memory only. */
    private readonly recentTriggers;
    /** Damped targets already named in the log. */
    private readonly dampedWarned;
    private readonly outageGapKeys;
    private state;
    private plan;
    private fault;
    private faultReport;
    private reader;
    private storeUnreadableSince;
    private catalog;
    /** Plugin, signal, and severity. A new summary does not refresh the settings screen. */
    private catalogStamp;
    private lastStoreWarnAt;
    private lastIncompleteWarnAt;
    private pendingRowSweep;
    private started;
    private stopped;
    private readonly timers;
    constructor(options: ControllerOptions);
    /**
     * Load state and start delivering.
     *
     * Throws `StateUnreadableError` when the state directory cannot be created
     * or the state file exists but cannot be read; the platform then disables
     * itself.
     */
    start(): void;
    /**
     * Stop timers and the sender, close the store, and finish writing state.
     * With `yieldState`, another instance now owns the state file, so a write
     * that was only waiting is dropped rather than written over theirs.
     */
    stop(options?: {
        yieldState?: boolean;
    }): Promise<void>;
    /** Called after any change HomeKit should see. */
    onChange(listener: () => void): void;
    isLevelOn(alertId: string, severity: Severity): boolean;
    /** A switch write. Updates desired state, persists it, wakes the sender and returns. */
    setLevel(alertId: string, severity: Severity, on: boolean): void;
    isMaintenanceOn(): boolean;
    setMaintenance(on: boolean): void;
    isSignalSwitchOn(ref: SignalRef): boolean;
    /** A signal switch write. Pages or resolves with the signal's settings. */
    setSignalSwitch(ref: SignalRef, on: boolean): void;
    isDeliveryFault(): boolean;
    /** Live counts for diagnostics. */
    gauges(): DeliveryGauges;
    private kick;
    private reconcileNow;
    /** A rejection stops counting once the desired state no longer matches it. */
    private pruneRejections;
    private post;
    /** Record what was *sent*, never the desired state at the moment the answer arrives. */
    private recordDelivered;
    private recordRejected;
    /** Alerts that had an unsent trigger during the outage and are now closed with nothing delivered. */
    private countSuperseded;
    /** Targets that sent {@link FLAP_MAX_TRIGGERS} triggers within the window. Forgets older triggers. */
    private dampedKeys;
    /** When a damped target's count falls below the limit: its oldest counted trigger leaves the window. */
    private dampingEndsAt;
    /**
     * Warn once per spell of damping, and wake the sender when the first one
     * ends. A spell lasts until the target's window clears, not until its held
     * trigger goes away: a flapping alert closes and reopens within one spell,
     * and must not warn each time.
     */
    private noteDamping;
    private handleDeadlines;
    private scheduleDeadline;
    private updateFault;
    /**
     * One line per change, logged here rather than by the sensor, so it appears
     * when the sensor is turned off too. A lone rejection says that other pages
     * still send.
     */
    private logFault;
    private notify;
    /**
     * The store is polled even when no plugin is allowed, because the settings
     * screen lists every plugin that writes to it. It is created only when a
     * plugin is allowed, and a missing or broken store is a fault only then.
     */
    private startSignals;
    /**
     * Every plugin's signals at the last read, for the settings screen and the
     * startup report. Undefined when the store has not been read. A store that
     * does not exist yet reads as empty. The text is the other plugin's and is
     * untrusted.
     */
    signalCatalog(): readonly CatalogEntry[] | undefined;
    /** Called when a plugin or signal appears or leaves, or a signal's severity changes. */
    onCatalogChange(listener: () => void): void;
    private pollSignals;
    private updateCatalog;
    private applySignalRows;
    /**
     * Switches a row change sets: every configured switch, plus a held switch
     * that still has saved state, which keeps following its row as before.
     */
    private drivenSwitches;
    /** Name each plugin once whose `updated_at` had to be replaced by the clock. */
    private reportBadClocks;
    /**
     * A busy store is routine and logs at debug, until it has been busy long
     * enough to open the delivery sensor. Then it warns like any other cause, so
     * the sensor never opens without a line that says why.
     */
    private noteStoreUnavailable;
    private noteStoreAvailable;
    private warnAboutKeyChange;
    /**
     * After a corrupt state file, mark every alert that is desired closed as
     * possibly open, so the reconciler sends it a resolve. A resolve with no
     * open alert is dropped by PagerDuty with a `202`, so this is safe. The mark
     * is `swept`, not a delivery: if the alert opens before the resolve goes
     * out, it still gets its trigger.
     */
    private sweepClosedAlerts;
    /** The same sweep for signals, once the first read says which exist. */
    private sweepClosedRows;
    /**
     * Drop switch state for levels and alerts removed from config, and timers
     * for removed alerts. Their delivered records stay, so they are resolved.
     */
    private forgetRemovedAlerts;
    private labelFor;
    /**
     * Keep a corrupt-file sweep's delivered records on a dry-run save.
     *
     * The unreadable file has already been moved aside. Without this, the dry
     * run would write an empty delivered map and the next real start would
     * never send those resolves.
     */
    private retainSweep;
    private persist;
    private requireState;
}
