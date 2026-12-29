"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.AlertController = void 0;
const node_path_1 = require("node:path");
const health_1 = require("./delivery/health");
const events_1 = require("./delivery/events");
const http_1 = require("./delivery/http");
const sender_1 = require("./delivery/sender");
const settings_1 = require("./settings");
const config_1 = require("./signals/config");
const schema_1 = require("./signals/schema");
const reader_1 = require("./signals/reader");
const desired_1 = require("./state/desired");
const model_1 = require("./state/model");
const mutations_1 = require("./state/mutations");
const reconcile_1 = require("./state/reconcile");
const store_1 = require("./state/store");
const errors_1 = require("./utils/errors");
const redact_1 = require("./utils/redact");
const steady_time_1 = require("./utils/steady-time");
const EMPTY_PLAN = { sendable: [], heldByMaintenance: [], damped: [], rejected: [] };
/** Owns desired and delivered state and keeps PagerDuty in line with it. */
class AlertController {
    options;
    config;
    log;
    now;
    bootId;
    store;
    sender;
    health = new health_1.DeliveryHealth();
    alertsById = new Map();
    allowed;
    /** Signals with a switch, by `<plugin>/<signal>`. */
    switches = new Map();
    listeners = [];
    catalogListeners = [];
    abort = new AbortController();
    knownForeignWriters = new Set();
    /** Plugins already named for writing an `updated_at` that is not Unix milliseconds. */
    knownBadClocks = new Set();
    /** When each target's recent triggers were accepted, by {@link steadyNow}, oldest first. In memory only. */
    recentTriggers = new Map();
    /** Damped targets already named in the log. */
    dampedWarned = new Set();
    outageGapKeys = new Set();
    /** The target the request in flight noted as "may be open", if it was the one to note it. */
    notedInFlight;
    ownDeadlines = { alerts: new Set(), maintenance: false };
    /** The clock less {@link steadyNow}, which changes when the clock is corrected. */
    clockOffset = 0;
    /**
     * How long to wait for each plugin that has not written its active signals
     * again since the store file was lost, by {@link steadyNow}. `countedAt` and
     * `savedAt` say up to when the wait is in the state, and in the state file.
     */
    lostSignalWaits = new Map();
    state;
    plan = EMPTY_PLAN;
    fault = false;
    faultReport = 'none';
    reader;
    /** By {@link steadyNow}. */
    storeUnreadableSince = null;
    catalog;
    /** Plugin, signal, and severity. A new summary does not refresh the settings screen. */
    catalogStamp = '';
    lastStoreWarnAt = 0;
    lastIncompleteWarnAt = Number.NEGATIVE_INFINITY;
    pendingRowSweep = false;
    started = false;
    stopped = false;
    timers = {};
    constructor(options) {
        this.options = options;
        this.config = options.config;
        this.log = options.log;
        this.now = options.now ?? Date.now;
        this.bootId = (options.readBootId ?? steady_time_1.readBootId)();
        for (const alert of this.config.alerts) {
            this.alertsById.set(alert.id, alert);
        }
        this.allowed = (0, config_1.allowedPlugins)(this.config);
        for (const signal of (0, config_1.signalSwitches)(this.config)) {
            this.switches.set((0, schema_1.signalRefKey)(signal), signal);
        }
        this.store = options.store ?? new store_1.StateStore({
            path: (0, node_path_1.join)(options.storageDir, settings_1.DATA_DIR_NAME, settings_1.STATE_FILE_NAME),
            log: this.log,
            persistDelivery: !this.config.options.dryRun,
            now: this.now,
        });
        this.sender = new sender_1.Sender({
            nextAction: () => this.reconcileNow().sendable[0],
            post: (action) => this.post(action),
            onDelivered: (action) => this.recordDelivered(action),
            onRejected: (action, reason) => this.recordRejected(action, reason),
            onNotAccepted: (action) => this.dropNoteInFlight(action),
            countSuperseded: (keys) => this.countSuperseded(keys),
            log: this.log,
            now: this.now,
            ...(options.random === undefined ? {} : { random: options.random }),
            ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
            ...(options.onRequest === undefined ? {} : { onRequest: options.onRequest }),
        });
    }
    // --- Lifecycle ---------------------------------------------------------------
    /**
     * Load state and start delivering.
     *
     * Throws `StateUnreadableError` when the state directory cannot be created
     * or the state file exists but cannot be read; the platform then disables
     * itself.
     */
    start() {
        this.clockOffset = this.now() - (0, steady_time_1.steadyNow)();
        const loaded = this.store.load();
        const state = loaded.state;
        this.state = state;
        this.recallOwnDeadlines(state);
        this.health.carryOver(state.faultCauses ?? []);
        this.warnAboutKeyChange((0, mutations_1.applyKeyChange)(state, (0, store_1.fingerprintRoutingKey)(this.config.routingKey)));
        if (loaded.outcome === 'corrupt') {
            this.sweepClosedAlerts();
            this.pendingRowSweep = this.allowed.length > 0;
            this.retainSweep();
        }
        (0, mutations_1.pruneSignals)(state, {
            allowed: this.allowed,
            switches: new Set(this.switches.keys()),
            held: (refKey) => (0, config_1.isSwitchHeld)(this.config, refKey),
        });
        this.forgetRemovedAlerts();
        if (state.maintenance.on && !this.config.maintenance.switch && !this.config.heldMaintenance) {
            (0, mutations_1.applyMaintenance)(state, { on: false, at: this.now(), maxMinutes: this.config.maintenance.maxMinutes });
            this.log.info('maintenance ended: maintenance.switch is off in config');
        }
        if (state.maintenance.on && state.maintenance.until === null) {
            // Only a hand-edited or damaged file has this. Without an end time,
            // maintenance would hold every new page until someone turned it off.
            const { maxMinutes } = this.config.maintenance;
            state.maintenance.until = this.now() + maxMinutes * 60_000;
            this.ownDeadlines.maintenance = true;
            this.log.warn(`maintenance had no end time; it now turns itself off in ${maxMinutes} min`);
        }
        this.handleDeadlines();
        this.persist();
        this.startSignals();
        this.warnAboutOldSignals();
        // Also wakes the sender, so a sender that stopped on an unexpected error
        // starts again without waiting for the next change.
        this.timers.health = setInterval(() => {
            this.updateFault();
            if (this.plan.sendable.length > 0) {
                this.sender.wake();
            }
        }, settings_1.DELIVERY_HEALTH_TICK_MS);
        this.timers.health.unref();
        this.started = true;
        this.kick();
    }
    /**
     * Stop timers and the sender, close the store, and finish writing state.
     * With `yieldState`, another instance now owns the state file, so a write
     * that was only waiting is dropped rather than written over theirs.
     */
    async stop(options = {}) {
        this.stopped = true;
        if (this.started && options.yieldState !== true) {
            // After the next boot, every saved deadline is taken as set by a clock that was right.
            this.followClock();
            if (this.lostSignalWaits.size > 0) {
                this.persist();
            }
        }
        clearTimeout(this.timers.deadline);
        clearInterval(this.timers.poll);
        clearInterval(this.timers.health);
        clearTimeout(this.timers.damping);
        this.abort.abort();
        await this.sender.stop();
        this.reader?.close();
        await this.store.close({ dropPending: options.yieldState === true });
    }
    /** Called after any change HomeKit should see. */
    onChange(listener) {
        this.listeners.push(listener);
    }
    // --- HomeKit-facing ------------------------------------------------------------
    isLevelOn(alertId, severity) {
        return this.requireState().levels[(0, model_1.levelKey)(alertId, severity)]?.on === true;
    }
    /** A switch write. Updates desired state, persists it, wakes the sender and returns. */
    setLevel(alertId, severity, on) {
        const alert = this.alertsById.get(alertId);
        if (alert === undefined || this.stopped) {
            return;
        }
        const state = this.requireState();
        const wasOn = state.levels[(0, model_1.levelKey)(alertId, severity)]?.on === true;
        this.followClock();
        if (!(0, mutations_1.applyLevelWrite)(state, alert, { severity, on, at: this.now() })) {
            return;
        }
        if (on) {
            this.ownDeadlines.alerts.add(alertId);
        }
        if (wasOn !== on) {
            this.log.info(`${(0, redact_1.forLog)(levelName(alert, severity))}: switched ${on ? 'on' : 'off'}`);
        }
        this.persist();
        this.scheduleDeadline();
        this.kick();
    }
    isMaintenanceOn() {
        return this.requireState().maintenance.on;
    }
    setMaintenance(on) {
        if (!this.config.maintenance.switch || this.stopped) {
            return;
        }
        const { maxMinutes } = this.config.maintenance;
        this.followClock();
        if (!(0, mutations_1.applyMaintenance)(this.requireState(), { on, at: this.now(), maxMinutes })) {
            return;
        }
        this.ownDeadlines.maintenance = true;
        this.log.info(on
            ? `maintenance on: new pages are held for up to ${maxMinutes} min; resolves still go out`
            : 'maintenance off: sending anything still active');
        this.persist();
        this.scheduleDeadline();
        this.kick();
    }
    isSignalSwitchOn(ref) {
        return (0, model_1.isSignalSwitchOn)(this.requireState(), (0, schema_1.signalRefKey)(ref));
    }
    /** A signal switch write. Pages or resolves with the signal's settings. */
    setSignalSwitch(ref, on) {
        const key = (0, schema_1.signalRefKey)(ref);
        const signal = this.switches.get(key);
        if (signal === undefined || this.stopped) {
            return;
        }
        if (!(0, mutations_1.applySignalSwitchWrite)(this.requireState(), key, { on, at: this.now() })) {
            return;
        }
        this.log.info(`${(0, redact_1.forLog)(signal.switchName)}: switched ${on ? 'on' : 'off'}`);
        this.persist();
        this.kick();
    }
    isDeliveryFault() {
        return this.fault;
    }
    /** Live counts for diagnostics. */
    gauges() {
        return {
            openAlerts: Object.values(this.requireState().delivered).filter((record) => record.swept !== true).length,
            pending: this.plan.sendable.length,
            heldByMaintenance: this.plan.heldByMaintenance.length,
            damped: this.plan.damped.length,
            rejected: this.plan.rejected.length,
            deliveryFault: this.fault,
            storeOk: this.allowed.length === 0 ? null : this.storeUnreadableSince === null,
            outage: this.sender.inOutage,
            stateWritable: this.store.writable,
        };
    }
    // --- Reconcile and send --------------------------------------------------------
    kick() {
        this.reconcileNow();
        this.sender.wake();
        this.notify();
    }
    reconcileNow() {
        const state = this.requireState();
        const steady = (0, steady_time_1.steadyNow)();
        const damped = this.dampedKeys(steady);
        const plan = (0, reconcile_1.reconcile)({
            desired: (0, desired_1.computeDesired)(this.config, state),
            delivered: state.delivered,
            rejected: state.rejected,
            maintenanceOn: state.maintenance.on,
            damped,
            hashContext: {
                routingKeyFingerprint: state.routingKeyFingerprint ?? '',
                region: this.config.region,
                pluginVersion: this.options.pluginVersion,
            },
        });
        this.pruneRejections(plan);
        this.noteDamping(plan, damped, steady);
        this.health.observe(plan, steady);
        if (this.sender.inOutage) {
            for (const action of plan.sendable) {
                if (action.kind === 'trigger') {
                    this.outageGapKeys.add(action.key);
                }
            }
        }
        this.plan = plan;
        this.updateFault();
        return plan;
    }
    /** A rejection stops counting once the desired state no longer matches it. */
    pruneRejections(plan) {
        const state = this.requireState();
        const outstanding = new Set(plan.rejected);
        let pruned = false;
        for (const key of Object.keys(state.rejected)) {
            if (!outstanding.has(key)) {
                delete state.rejected[key];
                pruned = true;
            }
        }
        if (pruned) {
            this.persist();
        }
    }
    post(action) {
        if (this.config.options.dryRun) {
            const what = action.kind === 'trigger' ? `trigger (${action.severity})` : 'resolve';
            this.log.info(`dry run: would send ${what} for ${(0, redact_1.forLog)(action.label)} as ${(0, redact_1.forLog)(action.dedupKey)}`);
            return Promise.resolve({ status: 202, body: '', headers: {} });
        }
        const body = (0, events_1.buildEvent)(action, { routingKey: this.config.routingKey, source: this.config.source });
        this.noteMaybeOpen(action);
        return (this.options.post ?? http_1.postJson)(settings_1.EVENTS_URLS[this.config.region], body, {
            connectTimeoutMs: settings_1.CONNECT_TIMEOUT_MS,
            totalTimeoutMs: settings_1.REQUEST_TIMEOUT_MS,
            maxBytes: settings_1.MAX_RESPONSE_BYTES,
            signal: this.abort.signal,
        });
    }
    /**
     * From here on PagerDuty may have the alert open, whatever becomes of the
     * answer, so the state says so before the request goes out. The page does
     * not wait for the disk: a slow or full disk must not hold it up, and the
     * write is queued ahead of a round trip that takes longer.
     */
    noteMaybeOpen(action) {
        this.notedInFlight = undefined;
        if (action.kind === 'trigger' && (0, mutations_1.markMaybeOpen)(this.requireState(), action, this.now())) {
            this.notedInFlight = action.key;
            this.persist();
        }
    }
    /**
     * PagerDuty certainly did not take this trigger, so it owes no resolve. A
     * note that was there before this request stays: it speaks for an earlier
     * one. Not saved on its own, because until the next change is saved the file
     * only owes a resolve that PagerDuty ignores.
     */
    dropNoteInFlight(action) {
        if (this.notedInFlight === action.key) {
            delete this.requireState().delivered[action.key];
        }
        this.notedInFlight = undefined;
    }
    /** Record what was *sent*, never the desired state at the moment the answer arrives. */
    recordDelivered(action) {
        const state = this.requireState();
        if (action.kind === 'trigger') {
            this.recentTriggers.set(action.key, [...(this.recentTriggers.get(action.key) ?? []), (0, steady_time_1.steadyNow)()]);
            const existing = (0, model_1.acceptedRecord)(state.delivered[action.key]);
            state.delivered[action.key] = {
                dedupKey: action.dedupKey,
                severity: action.severity,
                openedAt: existing?.dedupKey === action.dedupKey ? existing.openedAt : this.now(),
                summary: action.summary,
            };
        }
        else if (state.delivered[action.key]?.dedupKey === action.dedupKey) {
            delete state.delivered[action.key];
        }
        delete state.rejected[action.key];
        this.persist();
        this.notify();
    }
    recordRejected(action, reason) {
        this.dropNoteInFlight(action);
        this.requireState().rejected[action.key] = { desiredHash: action.hash, at: this.now(), reason };
        this.log.warn(`${(0, redact_1.forLog)(action.label)}: PagerDuty rejected the ${action.kind}: ${reason}. Not retried until the alert changes`);
        this.persist();
        this.reconcileNow();
        this.notify();
    }
    /**
     * Alerts that had an unsent trigger during the outage and are now closed.
     * One that may have been delivered still has its record here, and is left out.
     */
    countSuperseded(keys) {
        const state = this.requireState();
        const desired = (0, desired_1.computeDesired)(this.config, state);
        let count = 0;
        for (const key of new Set([...keys, ...this.outageGapKeys])) {
            if (desired.get(key)?.open !== true && state.delivered[key] === undefined) {
                count += 1;
            }
        }
        this.outageGapKeys.clear();
        return count;
    }
    // --- Flap damping ----------------------------------------------------------------
    /** Targets that sent {@link FLAP_MAX_TRIGGERS} triggers within the window. Forgets older triggers. */
    dampedKeys(now) {
        const damped = new Set();
        for (const [key, times] of this.recentTriggers) {
            const recent = times.filter((time) => now - time < settings_1.FLAP_WINDOW_MS);
            if (recent.length === 0) {
                this.recentTriggers.delete(key);
                continue;
            }
            this.recentTriggers.set(key, recent);
            if (recent.length >= settings_1.FLAP_MAX_TRIGGERS) {
                damped.add(key);
            }
        }
        return damped;
    }
    /** When a damped target's count falls below the limit: its oldest counted trigger leaves the window. */
    dampingEndsAt(key) {
        const times = this.recentTriggers.get(key) ?? [];
        return (times[times.length - settings_1.FLAP_MAX_TRIGGERS] ?? 0) + settings_1.FLAP_WINDOW_MS;
    }
    /**
     * Warn once per spell of damping, and wake the sender when the first one
     * ends. A spell lasts until the target's window clears, not until its held
     * trigger goes away: a flapping alert closes and reopens within one spell,
     * and must not warn each time.
     */
    noteDamping(plan, damped, now) {
        for (const key of this.dampedWarned) {
            if (!damped.has(key)) {
                this.dampedWarned.delete(key);
            }
        }
        let soonest;
        for (const key of plan.damped) {
            const endsAt = this.dampingEndsAt(key);
            soonest = Math.min(soonest ?? endsAt, endsAt);
            if (!this.dampedWarned.has(key)) {
                this.dampedWarned.add(key);
                const minutes = Math.max(1, Math.ceil((endsAt - now) / 60_000));
                this.log.warn(`${(0, redact_1.forLog)(this.labelFor(key))}: ${settings_1.FLAP_MAX_TRIGGERS} triggers in ${settings_1.FLAP_WINDOW_MS / 60_000} min; `
                    + `holding new triggers for up to ${minutes} min, then sending the current state. Resolves still go out`);
            }
        }
        clearTimeout(this.timers.damping);
        this.timers.damping = undefined;
        if (soonest !== undefined && !this.stopped) {
            this.timers.damping = setTimeout(() => this.kick(), Math.max(0, soonest - now));
            this.timers.damping.unref();
        }
    }
    // --- Timers --------------------------------------------------------------------
    /**
     * Take the deadlines that an earlier run set since this boot as set by this
     * one. Its clock may have been wrong as well, and be corrected only now.
     */
    recallOwnDeadlines(state) {
        const saved = state.ownDeadlines;
        delete state.ownDeadlines;
        if (saved === undefined || saved.bootId !== this.bootId) {
            return;
        }
        this.clockOffset = saved.clockOffset;
        this.ownDeadlines.maintenance = saved.maintenance;
        for (const id of saved.alerts) {
            this.ownDeadlines.alerts.add(id);
        }
        this.followClock();
    }
    /**
     * Notice a correction of the clock, and move the deadlines that were set
     * before it since the host booted. A board with no clock chip starts hours
     * behind, so without this a timer set before the correction would end at
     * once, and resolve an alert whose condition is still there. Called before a
     * deadline is checked or set, so a new one is never moved by an older
     * correction.
     *
     * A host that was suspended can look the same. Its timers then count only the
     * time awake, because a late resolve does less harm than an early one.
     */
    followClock() {
        const offset = this.now() - (0, steady_time_1.steadyNow)();
        const jump = Math.round(offset - this.clockOffset);
        if (Math.abs(jump) < settings_1.CLOCK_JUMP_MS) {
            return;
        }
        this.clockOffset = offset;
        if ((0, mutations_1.shiftDeadlines)(this.requireState(), this.ownDeadlines, jump)) {
            this.persist();
        }
    }
    handleDeadlines() {
        this.followClock();
        const state = this.requireState();
        const now = this.now();
        let changed = false;
        for (const alert of (0, mutations_1.cancelDisabledResolveTimers)(state, this.config.alerts)) {
            this.log.info(`${(0, redact_1.forLog)(alert.name)}: resolve timer cancelled; resolveAfterMinutes is 0`);
            changed = true;
        }
        for (const alert of (0, mutations_1.expireResolveTimers)(state, this.config.alerts, now)) {
            this.log.info(`${(0, redact_1.forLog)(alert.name)}: resolve timer expired; switched off`);
            changed = true;
        }
        if (state.maintenance.on && state.maintenance.until !== null && state.maintenance.until <= now) {
            (0, mutations_1.applyMaintenance)(state, { on: false, at: now, maxMinutes: this.config.maintenance.maxMinutes });
            this.log.warn(`maintenance turned itself off after ${this.config.maintenance.maxMinutes} min; paging is back on`);
            changed = true;
        }
        if (changed) {
            this.persist();
            if (this.started) {
                this.kick();
            }
        }
        this.scheduleDeadline();
    }
    scheduleDeadline() {
        clearTimeout(this.timers.deadline);
        this.timers.deadline = undefined;
        const deadline = (0, mutations_1.nextDeadline)(this.requireState(), this.config.alerts);
        if (deadline === undefined || this.stopped) {
            return;
        }
        // The deadline is a time of day and a timer is not, so look again often: the
        // clock may be corrected meanwhile. This also keeps the delay far below
        // 2^31-1 ms, past which setTimeout fires at once.
        const delay = Math.min(Math.max(0, deadline - this.now()), settings_1.DEADLINE_CHECK_MS);
        this.timers.deadline = setTimeout(() => this.handleDeadlines(), delay);
        this.timers.deadline.unref();
    }
    // --- Delivery sensor -------------------------------------------------------------
    updateFault() {
        const causes = this.health.causes({
            plan: this.plan,
            now: (0, steady_time_1.steadyNow)(),
            storeUnreadableSince: this.storeUnreadableSince,
        });
        this.saveFaultCauses(causes);
        const report = faultReportFor(causes);
        const fault = report !== 'none';
        if (fault === this.fault && report === this.faultReport) {
            return;
        }
        this.logFault(report);
        this.fault = fault;
        this.faultReport = report;
        this.notify();
    }
    /** Remember what has the sensor open, so a restart does not close it before a page has gone out. */
    saveFaultCauses(causes) {
        const state = this.requireState();
        const lasting = model_1.LASTING_CAUSES.filter((cause) => causes.includes(cause));
        if (lasting.join() === (state.faultCauses ?? []).join()) {
            return;
        }
        if (lasting.length > 0) {
            state.faultCauses = lasting;
        }
        else {
            delete state.faultCauses;
        }
        this.persist();
    }
    /**
     * One line per change, logged here rather than by the sensor, so it appears
     * when the sensor is turned off too. A lone rejection says that other pages
     * still send.
     */
    logFault(report) {
        const sensor = this.config.options.deliveryFaultSensor;
        if (report === 'none') {
            this.log.info(`pages are going out again${sensor ? '; delivery sensor closed' : ''}`);
        }
        else if (report === 'rejected') {
            this.log.warn(`PagerDuty rejected a page${sensor ? '; delivery sensor open' : ''}. Other pages still send`);
        }
        else {
            this.log.warn(`pages are not going out${sensor ? '; delivery sensor open' : ''}`);
        }
    }
    notify() {
        for (const listener of this.listeners) {
            try {
                listener();
            }
            catch (error) {
                this.log.debug(`change listener failed: ${(0, errors_1.describeError)(error)}`);
            }
        }
    }
    // --- Signal store ----------------------------------------------------------------
    /**
     * The store is polled even when no plugin is allowed, because the settings
     * screen lists every plugin that writes to it. It is created only when a
     * plugin is allowed, and a missing or broken store is a fault only then.
     */
    startSignals() {
        const path = (0, node_path_1.join)(this.options.storageDir, settings_1.DATA_DIR_NAME, settings_1.SIGNAL_INTERFACE_ID, settings_1.SIGNAL_STORE_FILE_NAME);
        const create = this.options.createReader
            ?? ((file, allowed) => new reader_1.SignalReader({ path: file, allowed, log: this.log }));
        this.reader = create(path, this.allowed);
        if (this.allowed.length > 0) {
            try {
                this.reader.create();
            }
            catch (error) {
                this.noteStoreUnavailable((0, errors_1.describeError)(error));
            }
        }
        this.pollSignals();
        this.timers.poll = setInterval(() => this.pollSignals(), settings_1.SIGNAL_POLL_MS);
        this.timers.poll.unref();
    }
    /**
     * Every plugin's signals at the last read, for the settings screen and the
     * startup report. Undefined when the store has not been read. A store that
     * does not exist yet reads as empty. The text is the other plugin's and is
     * untrusted.
     */
    signalCatalog() {
        return this.catalog;
    }
    /** Called when a plugin or signal appears or leaves, or a signal's severity changes. */
    onCatalogChange(listener) {
        this.catalogListeners.push(listener);
    }
    pollSignals() {
        const result = this.reader?.poll();
        if (result === undefined || this.stopped) {
            return;
        }
        if (result.kind === 'unavailable') {
            if (result.reason === 'missing') {
                this.updateCatalog([]);
            }
            if (this.allowed.length > 0) {
                this.noteStoreUnavailable(result.reason);
            }
            else if (result.reason !== 'missing') {
                this.log.debug(`signal store unavailable (${result.reason})`);
            }
            return;
        }
        this.noteStoreAvailable();
        if (result.kind === 'rows') {
            this.updateCatalog(result.catalog);
            this.applySignalRows(result);
            this.waitForLostSignals(result);
        }
        this.endLostSignals();
        if ((0, mutations_1.markSwitchesRead)(this.requireState())) {
            this.store.saveSoon(this.requireState());
        }
    }
    updateCatalog(catalog) {
        this.catalog = catalog;
        const stamp = catalog.map((entry) => `${(0, schema_1.signalRefKey)(entry)} ${entry.severity}`).join('\n');
        if (stamp === this.catalogStamp) {
            return;
        }
        this.catalogStamp = stamp;
        for (const listener of this.catalogListeners) {
            try {
                listener();
            }
            catch (error) {
                this.log.debug(`catalog listener failed: ${(0, errors_1.describeError)(error)}`);
            }
        }
    }
    applySignalRows(result) {
        for (const entry of result.catalog) {
            const named = this.knownForeignWriters.has(entry.plugin) || (0, config_1.isSignalHeld)(this.config, (0, schema_1.signalRefKey)(entry));
            if (!this.allowed.includes(entry.plugin) && !named) {
                this.knownForeignWriters.add(entry.plugin);
                this.log.info(`signal store: ${(0, redact_1.forLog)(entry.plugin)} writes signals; allow it under Plugin Signals to page for it`);
            }
        }
        if (result.invalidRows > 0) {
            this.log.debug(`signal store: ${result.invalidRows} row(s) failed validation and were ignored`);
        }
        if (!result.complete) {
            const line = 'signal store holds more rows than are read; rows that have gone are not cleared until it shrinks';
            if (this.now() - this.lastIncompleteWarnAt >= settings_1.OUTAGE_REWARN_MS) {
                this.lastIncompleteWarnAt = this.now();
                this.log.warn(line);
            }
            else {
                this.log.debug(line);
            }
        }
        const state = this.requireState();
        const { isNewStore, hasStoreChanged } = this.noteStoreFile(result);
        const applied = (0, mutations_1.applyRows)(state, {
            rows: result.rows,
            complete: result.complete,
            allowed: this.allowed,
            switches: this.drivenSwitches(state),
            now: this.now(),
            isNewStore,
        });
        if (isNewStore) {
            this.lostSignalWaits.clear();
            const kept = Object.values(state.rowsSeen).filter((seen) => seen.unwritten === true).length;
            if (kept > 0) {
                this.log.info(`signal store: the file is new; ${kept} active signal(s) stay as they were while waiting for their plugins to write them again`);
            }
        }
        this.reportBadClocks(applied.timeOutOfRange);
        const swept = this.pendingRowSweep && this.sweepClosedRows();
        this.pendingRowSweep = false;
        if (swept) {
            this.retainSweep();
        }
        // A summary-only edit is dirty without counting as a row change, so the
        // switch stays put and the open alert still gets the new title. Its write
        // waits a little, so a writer that rewords a summary often costs one
        // write, not one per poll; a page or resolve it causes still writes at once.
        // The store file is saved at once, together with the rows it lacks: on its
        // own, it would make those rows read as cleared after a crash.
        if (applied.dirty || swept || hasStoreChanged) {
            if (applied.changed.length === 0 && !swept && !hasStoreChanged) {
                this.store.saveSoon(this.requireState());
            }
            else {
                this.persist();
            }
            this.scheduleDeadline();
            this.kick();
        }
    }
    /**
     * Remember which file the rows come from. It is a new one when the file was
     * deleted, or restored from a backup, since the last read. It counts as new
     * until it has been read whole: before that, a row it seems to lack may only
     * be unread.
     */
    noteStoreFile({ store, complete }) {
        const state = this.requireState();
        const known = state.signalStore;
        if (store === undefined || !complete || (known?.ino === store.ino && known.bornAt === store.bornAt)) {
            return { isNewStore: false, hasStoreChanged: false };
        }
        const isNewStore = known !== undefined && !(0, model_1.isSameStoreFile)(known, store);
        const since = isNewStore ? this.now() : known?.since;
        state.signalStore = { ...store, ...(since === undefined ? {} : { since }) };
        return { isNewStore, hasStoreChanged: true };
    }
    /**
     * Decide how long to wait for each plugin whose active signals are not in a
     * new store file. Deleting a row that a file never had leaves no trace in it,
     * so without an end such a signal would stay active for good. The wait is
     * short once the plugin has written something there, and long until then. The
     * long one counts the time that earlier runs waited.
     */
    waitForLostSignals(result) {
        if (!result.complete) {
            // A signal may have been written again and only be unread.
            this.lostSignalWaits.clear();
            return;
        }
        const writers = new Set(result.rows.map((row) => row.plugin));
        const now = (0, steady_time_1.steadyNow)();
        for (const [plugin, waitedMs] of (0, mutations_1.pluginsWithUnwrittenRows)(this.requireState())) {
            const hasWritten = writers.has(plugin);
            const wait = this.lostSignalWaits.get(plugin);
            if (this.allowed.includes(plugin) && (wait === undefined || (hasWritten && !wait.hasWritten))) {
                const waitMs = hasWritten ? settings_1.LOST_SIGNAL_GRACE_MS : Math.max(settings_1.LOST_SIGNAL_GRACE_MS, settings_1.LOST_SIGNAL_LIMIT_MS - waitedMs);
                this.lostSignalWaits.set(plugin, { countedAt: now, savedAt: now, ...wait, hasWritten, endsAt: now + waitMs });
            }
        }
    }
    /** Count signals as cleared once the wait for their plugin is over. Only after a poll that could read the store. */
    endLostSignals() {
        const state = this.requireState();
        const now = (0, steady_time_1.steadyNow)();
        for (const [plugin, wait] of this.lostSignalWaits) {
            (0, mutations_1.addWaitedTime)(state, plugin, Math.round(now - wait.countedAt));
            wait.countedAt = now;
            if (now < wait.endsAt) {
                if (now - wait.savedAt >= settings_1.LOST_SIGNAL_SAVE_MS) {
                    wait.savedAt = now;
                    this.persist();
                }
                continue;
            }
            this.lostSignalWaits.delete(plugin);
            const cleared = (0, mutations_1.clearUnwrittenRows)(state, plugin, { switches: this.drivenSwitches(state), now: this.now() });
            if (cleared.length > 0) {
                this.log.warn(`signal store: ${(0, redact_1.forLog)(plugin)} has not written ${cleared.length} active signal(s) again since the file was lost; `
                    + `counting as cleared: ${cleared.map(redact_1.forLog).join(', ')}`);
                this.persist();
                this.kick();
            }
        }
    }
    /**
     * Name each signal that has been open for a long time. A row has no expiry,
     * so one whose plugin was removed while it was active never clears by itself,
     * and nothing else would say why its alert stays open.
     */
    warnAboutOldSignals() {
        const now = this.now();
        for (const target of (0, desired_1.computeDesired)(this.config, this.requireState()).values()) {
            const age = now - target.changedAt;
            if (target.key.startsWith(model_1.SIGNAL_TARGET_PREFIX) && target.open && age >= settings_1.LONG_ACTIVE_SIGNAL_MS) {
                this.log.warn(`signal store: ${(0, redact_1.forLog)(target.label)} has been active for ${formatDays(age)}. If that plugin no longer runs, `
                    + 'its alert stays open until you turn off Allow this plugin to page for it');
            }
        }
    }
    /**
     * Switches a row change sets: every configured switch, plus a held switch
     * that still has saved state, which keeps following its row as before.
     */
    drivenSwitches(state) {
        const held = Object.keys(state.switches).filter((refKey) => (0, config_1.isSwitchHeld)(this.config, refKey));
        return new Set([...this.switches.keys(), ...held]);
    }
    /** Name each plugin once whose `updated_at` had to be replaced by the clock. */
    reportBadClocks(refKeys) {
        for (const key of refKeys) {
            const plugin = key.slice(0, key.lastIndexOf('/'));
            if (!this.knownBadClocks.has(plugin)) {
                this.knownBadClocks.add(plugin);
                this.log.info(`signal store: ${(0, redact_1.forLog)(plugin)} wrote an updated_at that is not a time in Unix milliseconds; using the time it was read`);
            }
        }
    }
    /**
     * A busy store is routine and logs at debug, until it has been busy long
     * enough to open the delivery sensor. Then it warns like any other cause, so
     * the sensor never opens without a line that says why.
     */
    noteStoreUnavailable(reason) {
        const now = this.now();
        const steady = (0, steady_time_1.steadyNow)();
        this.storeUnreadableSince ??= steady;
        const line = `signal store unavailable (${reason}); keeping the last rows read`;
        const quietBusy = reason === 'busy' && steady - this.storeUnreadableSince < settings_1.SIGNAL_STORE_FAULT_AFTER_MS;
        if (!quietBusy && now - this.lastStoreWarnAt >= settings_1.OUTAGE_REWARN_MS) {
            this.lastStoreWarnAt = now;
            this.log.warn(line);
        }
        else {
            this.log.debug(line);
        }
        this.updateFault();
    }
    noteStoreAvailable() {
        if (this.storeUnreadableSince === null) {
            return;
        }
        if (this.lastStoreWarnAt > 0) {
            this.log.info('signal store readable again');
        }
        this.storeUnreadableSince = null;
        this.lastStoreWarnAt = 0;
        this.updateFault();
    }
    // --- Startup housekeeping ------------------------------------------------------------
    warnAboutKeyChange(orphaned) {
        const list = (keys, what) => (keys.length === 0
            ? []
            : [`${keys.length} alert(s) ${what} open: ${keys.map((key) => (0, redact_1.forLog)(this.labelFor(key))).join(', ')}`]);
        const parts = [...list(orphaned.open, 'were'), ...list(orphaned.maybeOpen, 'may be')];
        if (parts.length === 0) {
            return;
        }
        this.log.warn(`the integration key changed while ${parts.join('; ')}. `
            + 'PagerDuty ignores a resolve sent on a different key, so resolve these in PagerDuty by hand. '
            + 'Anything still active is being sent on the new key');
    }
    /**
     * After a corrupt state file, mark every alert that is desired closed as
     * possibly open, so the reconciler sends it a resolve. A resolve with no
     * open alert is dropped by PagerDuty with a `202`, so this is safe. The mark
     * is `swept`, not a delivery: if the alert opens before the resolve goes
     * out, it still gets its trigger.
     */
    sweepClosedAlerts() {
        const state = this.requireState();
        const desired = (0, desired_1.computeDesired)(this.config, state);
        let count = 0;
        for (const alert of this.config.alerts) {
            const target = desired.get((0, model_1.alertTargetKey)(alert.id));
            if (target !== undefined && !target.open && state.delivered[target.key] === undefined) {
                state.delivered[target.key] = (0, model_1.sweptRecord)(target.dedupKey, this.now());
                count += 1;
            }
        }
        if (count > 0) {
            this.log.warn(`sending resolve for ${count} alert(s) the lost state file may have left open`);
        }
    }
    /** The same sweep for signals, once the first read says which exist. */
    sweepClosedRows() {
        const state = this.requireState();
        const desired = (0, desired_1.computeDesired)(this.config, state);
        let swept = false;
        for (const target of desired.values()) {
            if (target.key.startsWith(model_1.SIGNAL_TARGET_PREFIX) && !target.open && !target.held && state.delivered[target.key] === undefined) {
                state.delivered[target.key] = (0, model_1.sweptRecord)(target.dedupKey, this.now());
                swept = true;
            }
        }
        return swept;
    }
    /**
     * Drop switch state for levels and alerts removed from config, and timers
     * for removed alerts. Their delivered records stay, so they are resolved.
     */
    forgetRemovedAlerts() {
        const state = this.requireState();
        const held = (0, desired_1.allHeldAlertIds)(this.config, state);
        (0, mutations_1.pruneLevels)(state, this.config.alerts, [...held]);
        const kept = new Set([...this.alertsById.keys(), ...held]);
        for (const id of Object.keys(state.alerts)) {
            if (!kept.has(id)) {
                delete state.alerts[id];
            }
        }
    }
    labelFor(targetKey) {
        const alert = this.alertsById.get(targetKey.replace(/^alert:/, ''));
        return alert?.name ?? targetKey.replace(/^(?:alert|signal):/, '');
    }
    /**
     * Keep a corrupt-file sweep's delivered records on a dry-run save.
     *
     * The unreadable file has already been moved aside. Without this, the dry
     * run would write an empty delivered map and the next real start would
     * never send those resolves.
     */
    retainSweep() {
        if (this.config.options.dryRun) {
            this.store.retainDelivered(this.requireState().delivered);
        }
    }
    persist() {
        const state = this.requireState();
        if (this.bootId !== undefined) {
            const { alerts, maintenance } = this.ownDeadlines;
            state.ownDeadlines = { bootId: this.bootId, clockOffset: this.clockOffset, alerts: [...alerts], maintenance };
        }
        void this.store.save(state);
    }
    requireState() {
        if (this.state === undefined) {
            throw new Error('controller used before start()');
        }
        return this.state;
    }
}
exports.AlertController = AlertController;
function formatDays(ms) {
    const days = Math.floor(ms / (24 * 60 * 60 * 1_000));
    return days === 1 ? '1 day' : `${days} days`;
}
function levelName(alert, severity) {
    return alert.levels.find((level) => level.severity === severity)?.name ?? alert.name;
}
/** A lone rejection is not an outage. A stall or an unreadable store is. */
function faultReportFor(causes) {
    if (causes.length === 0) {
        return 'none';
    }
    return causes.length === 1 && causes[0] === 'rejected' ? 'rejected' : 'outage';
}
