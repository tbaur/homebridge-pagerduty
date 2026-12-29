/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The platform: accessory lifecycle and wiring.
 *
 * It owns two things and delegates everything else to the controller.
 *
 * **Which accessories exist.** Configuration is validated once, expanded into
 * a list of accessories, and reconciled against what Homebridge restored from
 * its cache. Adopting a restored accessory rather than recreating it is what
 * keeps a tile attached to its room, its scenes and its automations.
 *
 * **What happens when configuration is unusable.** The platform disables
 * itself and leaves cached accessories registered, so HomeKit shows No
 * Response instead of losing the rooms built on them. Only a usable config
 * unregisters anything: an alert switch when its alert `id` is removed, and a
 * signal switch when its box is unchecked, its signal is muted or its plugin is
 * no longer allowed. Whatever is held keeps its accessories: an alert, a signal
 * or the maintenance switch that could not be read, and a signal switch past
 * the cap. While anything is held, an accessory that no longer says what it is
 * stays too, because it may be one of those.
 *
 * It also takes the storage directory's instance lock before it starts, so a
 * second copy of the plugin in another child bridge waits instead of sharing
 * the state file.
 */
import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge' with { 'resolution-mode': 'import' };
import { type AccessoryHost } from './devices';
import type { Severity, SignalRef } from './types';
/** Homebridge's dynamic platform for PagerDuty alerts. */
export declare class PagerDutyPlatform implements DynamicPlatformPlugin, AccessoryHost {
    readonly api: API;
    readonly log: Logging;
    readonly pluginVersion: string;
    private readonly restored;
    private readonly handlers;
    /** Created once the config is known to be usable; diagnostics report only a running platform. */
    private diagnostics;
    private controller;
    private schemaWriter;
    private config;
    private diagnosticsTimer;
    private lock;
    /** The heartbeat while this instance runs, or the retry while it waits for the lock. */
    private lockTimer;
    private lastDiagnosticsHealth;
    constructor(log: Logging, platformConfig: PlatformConfig, api: API);
    get hap(): API['hap'];
    /** Homebridge hands back every accessory it restored from its cache. */
    configureAccessory(accessory: PlatformAccessory): void;
    /**
     * Start once this instance holds the storage directory's lock. While another
     * live instance holds it, keep the cached accessories at No Response and try
     * again on a timer.
     */
    private start;
    /** Answer No Response, and start once the lock can be taken. */
    private waitForLock;
    /**
     * True when this instance may start.
     *
     * On the first try, a file system error lets it start: the state file would
     * hit the same error and disable the platform with a clear reason, and
     * failing closed here would only hide that reason. The heartbeat then keeps
     * trying to take the lock. While waiting for another instance, an error
     * keeps it waiting, because that instance is still there.
     */
    private tryLock;
    private run;
    /** Keep the Plugin Signals section of the settings screen in line with the signal store. */
    private startSettingsScreen;
    /**
     * Check the lock on a timer, refreshing it when due. If another instance now
     * owns it, the two raced for the lock and this one lost, so it stops sending
     * and waits rather than share the state file.
     *
     * An instance that started without the lock keeps trying to take it here.
     * Once it has it, it checks it like any holder.
     */
    private startHeartbeat;
    /** Refresh the held lock. Returns the other instance that now owns it. */
    private checkLock;
    /** Take the lock this instance started without. Returns the live instance that holds it instead. */
    private takeLockLate;
    /** Stop the controller and wait for the lock, leaving the state file to the other instance. */
    private stepBack;
    private stop;
    /** Keep cached accessories registered, answering No Response. */
    private keepRestoredUnavailable;
    /**
     * Bring the registered accessory set in line with configuration.
     *
     * Held accessories are neither adopted nor removed: they stay registered and
     * answer No Response until the entry is fixed.
     *
     * Returns which accessories were created and which were renamed, for the
     * startup report.
     */
    private syncAccessories;
    /** Returns the previous name when the accessory had to be renamed. */
    private adopt;
    /** Make a cached accessory answer No Response, without touching its identity. */
    private keepUnavailable;
    private attachHandler;
    /** Seeded from the identity key alone: alert id plus severity, never a name. */
    private uuidFor;
    private refreshAll;
    isLevelOn(alertId: string, severity: Severity): boolean;
    setLevel(alertId: string, severity: Severity, on: boolean): void;
    isSignalSwitchOn(signal: SignalRef): boolean;
    setSignalSwitch(signal: SignalRef, on: boolean): void;
    isMaintenanceOn(): boolean;
    setMaintenance(on: boolean): void;
    isDeliveryFault(): boolean;
    /**
     * The running controller. While this instance stops or steps back there is
     * none, and the switches still have their usual handlers for a moment.
     */
    private requireController;
    private gauges;
    private startDiagnostics;
    private stopDiagnostics;
    private diagnosticsHeartbeat;
    private emitDiagnostic;
}
