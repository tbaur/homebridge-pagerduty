"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The persisted state, its keys, and the desired-state type the
 * reconciler compares against it.
 *
 * Two states, both persisted. **Desired**: for each alert, whether it should be
 * open and at what severity, derived from the switches, the signal rows, the
 * resolve timers and the maintenance switch. **Delivered**: what PagerDuty has
 * accepted, written only after a `2xx`. One sender closes the gap between
 * them. Restart, outage and maintenance then need no rules of their own.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.SIGNAL_TARGET_PREFIX = exports.ALERT_TARGET_PREFIX = exports.LASTING_CAUSES = exports.STATE_VERSION = void 0;
exports.isSameStoreFile = isSameStoreFile;
exports.sweptRecord = sweptRecord;
exports.acceptedRecord = acceptedRecord;
exports.emptyState = emptyState;
exports.isSignalSwitchOn = isSignalSwitchOn;
exports.levelKey = levelKey;
exports.alertTargetKey = alertTargetKey;
exports.signalTargetKey = signalTargetKey;
exports.alertDedupKey = alertDedupKey;
exports.signalDedupKey = signalDedupKey;
exports.maxSeverity = maxSeverity;
exports.heldTarget = heldTarget;
const types_1 = require("../types");
/** Bumped only for a change an older version cannot read. */
exports.STATE_VERSION = 1;
/** True unless the two are known to be different files. */
function isSameStoreFile(a, b) {
    return a.ino === b.ino && (a.bornAt === null || b.bornAt === null || a.bornAt === b.bornAt);
}
/** Why the delivery sensor is open, apart from a rejection, which has its own record. */
exports.LASTING_CAUSES = ['store', 'stalled'];
/**
 * The placeholder for an alert that may be open.
 *
 * A release before 2.3.0 does not know `swept` and reads this as a delivery.
 * The lowest severity and a summary that matches nothing make it send the page
 * anyway, as a raise or a new title.
 */
function sweptRecord(dedupKey, at) {
    return { dedupKey, severity: types_1.SEVERITIES[0], openedAt: at, summary: '', swept: true };
}
/** The record of what PagerDuty accepted, or undefined for none or for a sweep placeholder. */
function acceptedRecord(record) {
    return record?.swept === true ? undefined : record;
}
/** A state with nothing in it: first run, or after a corrupt file. */
function emptyState() {
    return {
        version: exports.STATE_VERSION,
        routingKeyFingerprint: null,
        levels: {},
        alerts: {},
        maintenance: { on: false, since: null, until: null },
        rowsSeen: {},
        switches: {},
        delivered: {},
        rejected: {},
    };
}
/** True while a signal switch is on. Keyed by `<plugin>/<signal>`. */
function isSignalSwitchOn(state, refKey) {
    return state.switches[refKey]?.on ?? state.rowsSeen[refKey]?.active ?? false;
}
/** Key for one level switch. */
function levelKey(alertId, severity) {
    return `${alertId}:${severity}`;
}
/** What an alert's target key starts with, before its id. */
exports.ALERT_TARGET_PREFIX = 'alert:';
/** Target key for a configured alert. */
function alertTargetKey(alertId) {
    return `${exports.ALERT_TARGET_PREFIX}${alertId}`;
}
/** What a signal's target key starts with, before `<plugin>/<signal>`. */
exports.SIGNAL_TARGET_PREFIX = 'signal:';
/** Target key for a signal, with or without a switch. */
function signalTargetKey(ref) {
    return `${exports.SIGNAL_TARGET_PREFIX}${ref.plugin}/${ref.signal}`;
}
/** `dedup_key` for an alert: `<source>/<alertId>`. */
function alertDedupKey(source, alertId) {
    return `${source}/${alertId}`;
}
/**
 * `dedup_key` for a signal: `<source>/<plugin>/<signal>`.
 *
 * An alert id cannot contain `/`, so the two forms cannot collide. At most
 * 32 + 1 + 128 + 1 + 64 = 226 characters, under PagerDuty's 255.
 */
function signalDedupKey(source, ref) {
    return `${source}/${ref.plugin}/${ref.signal}`;
}
/** The highest severity in a list, or undefined for an empty one. */
function maxSeverity(severities) {
    let best;
    for (const severity of severities) {
        if (best === undefined || (0, types_1.severityRank)(severity) > (0, types_1.severityRank)(best)) {
            best = severity;
        }
    }
    return best;
}
/** A placeholder target for a held alert. Only `held` is read. */
function heldTarget(key, label) {
    return {
        key,
        label,
        open: false,
        severity: types_1.SEVERITIES[0],
        dedupKey: '',
        summary: '',
        changedAt: 0,
        bypassMaintenance: false,
        held: true,
        details: { component: '', group: '', custom: {} },
    };
}
