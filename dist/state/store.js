"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Loading and saving the state file.
 *
 * Starting empty is a kind of clear, and a read error is never a clear. So the
 * three ways a load can go are handled differently:
 *
 * - `ENOENT`: first run. Start empty.
 * - Unparseable, or a shape this version does not know: rename the file aside
 *   and start empty. The caller then resolves every key that is desired closed,
 *   so nothing the lost file knew about is left open in PagerDuty.
 * - Any other read error (`EACCES`, `EIO`), or a directory that cannot be
 *   created: throw. The platform disables itself, because starting empty would
 *   hide whatever is wrong with the disk.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.StateStore = void 0;
exports.fingerprintRoutingKey = fingerprintRoutingKey;
exports.parseState = parseState;
const node_crypto_1 = require("node:crypto");
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const settings_1 = require("../settings");
const types_1 = require("../types");
const atomic_file_1 = require("../utils/atomic-file");
const errors_1 = require("../utils/errors");
const private_mode_1 = require("../utils/private-mode");
const model_1 = require("./model");
/**
 * Corrupt state files kept for a look afterwards. Policy: enough to compare a
 * few, and no more, because each one holds the names of the user's alerts.
 */
const KEEP_CORRUPT_FILES = 3;
/** SHA-256 of the routing key. The only form of the key that is ever persisted. */
function fingerprintRoutingKey(routingKey) {
    return (0, node_crypto_1.createHash)('sha256').update(routingKey).digest('hex');
}
/** Reads and writes `homebridge-pagerduty/state.json`. */
class StateStore {
    options;
    now;
    write;
    chain = Promise.resolve();
    /**
     * The snapshot the next queued write will take, while that write has not
     * started. A later save replaces it, so a burst of changes costs one write
     * after the one in progress, not one each.
     */
    queued;
    /** The newest snapshot handed to a write, so a retry writes the latest state. */
    latest;
    /** Why the last write failed, until one succeeds. */
    writeError;
    lastErrorLogAt = Number.NEGATIVE_INFINITY;
    retry;
    /** The wait before the next retry. Doubles while writes keep failing, up to an hour. */
    retryDelayMs = settings_1.STATE_WRITE_RETRY_MS;
    /** Set by {@link close}: no write starts after it, so a stopped instance cannot overwrite another's file. */
    closed = false;
    /** The live state a {@link saveSoon} will write, and its timer. */
    deferredState;
    deferred;
    /**
     * What a dry-run save puts back. Delivery and the key fingerprint are loaded
     * from disk. {@link retainDelivered} can add resolve-sweep records on top,
     * because those are work the next real start still has to do.
     */
    diskBook = {
        delivered: {},
        rejected: {},
        routingKeyFingerprint: null,
    };
    constructor(options) {
        this.options = options;
        this.now = options.now ?? Date.now;
        this.write = options.write ?? atomic_file_1.writeJsonAtomic;
    }
    /** Load the state file. Throws {@link StateUnreadableError}; see the file header. */
    load() {
        const directory = (0, node_path_1.dirname)(this.options.path);
        try {
            (0, node_fs_1.mkdirSync)(directory, { recursive: true, mode: settings_1.PRIVATE_DIR_MODE });
        }
        catch (error) {
            throw new errors_1.StateUnreadableError('state directory could not be created', { cause: error });
        }
        try {
            if ((0, private_mode_1.tightenToOwner)(directory, settings_1.PRIVATE_DIR_MODE) === 'tightened') {
                this.options.log.info(`tightened ${directory} to owner-only`);
            }
        }
        catch (error) {
            // The files inside are owner-only either way, so this is not worth
            // stopping the platform for.
            this.options.log.debug(`could not tighten ${directory}: ${(0, errors_1.describeError)(error)}`);
        }
        let raw;
        try {
            raw = (0, node_fs_1.readFileSync)(this.options.path, 'utf8');
        }
        catch (error) {
            if ((0, errors_1.errorCode)(error) === 'ENOENT') {
                return { state: (0, model_1.emptyState)(), outcome: 'fresh' };
            }
            throw new errors_1.StateUnreadableError('state file could not be read', { cause: error });
        }
        const state = parseState(raw);
        if (state === undefined) {
            this.moveAside(newerStateVersion(raw));
            return { state: (0, model_1.emptyState)(), outcome: 'corrupt' };
        }
        this.diskBook = {
            delivered: { ...state.delivered },
            rejected: { ...state.rejected },
            routingKeyFingerprint: state.routingKeyFingerprint,
        };
        return { state, outcome: 'loaded' };
    }
    /**
     * Remember delivered records that a dry-run save must keep.
     *
     * Merges. A later sweep adds its own records without dropping an earlier
     * one, and a dry-run "delivery" deleting the in-memory copy does not remove
     * them: nothing was sent.
     */
    retainDelivered(delivered) {
        this.diskBook.delivered = { ...this.diskBook.delivered, ...structuredClone(delivered) };
    }
    /** False from a failed write until a write succeeds. */
    get writable() {
        return this.writeError === undefined;
    }
    /**
     * Persist a snapshot. Writes are serialized, so the file always ends up
     * holding the most recent one. Saves that arrive while a write is in progress
     * are merged: only the newest of them is written next, because each one
     * holds the whole state. Never rejects: a failed write is logged at most
     * hourly and tried again after {@link STATE_WRITE_RETRY_MS}, doubling while
     * it keeps failing, and any later change writes the whole state again.
     */
    save(state) {
        clearTimeout(this.deferred);
        this.deferred = undefined;
        this.deferredState = undefined;
        const snapshot = this.options.persistDelivery
            ? structuredClone(state)
            : { ...structuredClone(state), ...structuredClone(this.diskBook) };
        return this.enqueue(snapshot);
    }
    /** Resolves once every queued write has finished. */
    flush() {
        return this.chain;
    }
    /**
     * Persist within {@link DEFERRED_SAVE_MS}, for a change that only matters
     * if nothing else writes first. Takes the live state and snapshots it when
     * the write starts, so a burst costs one write. Any {@link save} replaces it.
     */
    saveSoon(state) {
        this.deferredState = state;
        if (this.deferred === undefined && !this.closed) {
            this.deferred = setTimeout(() => {
                void this.saveDeferred();
            }, settings_1.DEFERRED_SAVE_MS);
            this.deferred.unref();
        }
    }
    /**
     * Write a pending {@link saveSoon}, cancel a pending retry, finish every
     * queued write, and start no more. With `dropPending`, for an instance that
     * is giving the file to another one, the pending write is dropped instead.
     */
    close(options = {}) {
        if (this.deferredState !== undefined && options.dropPending !== true) {
            void this.saveDeferred();
        }
        clearTimeout(this.deferred);
        this.deferred = undefined;
        this.deferredState = undefined;
        this.closed = true;
        clearTimeout(this.retry);
        this.retry = undefined;
        return this.chain;
    }
    saveDeferred() {
        const state = this.deferredState;
        return state === undefined ? this.chain : this.save(state);
    }
    enqueue(snapshot) {
        if (this.closed) {
            return this.chain;
        }
        this.latest = snapshot;
        clearTimeout(this.retry);
        this.retry = undefined;
        if (this.queued !== undefined) {
            this.queued = snapshot;
            return this.chain;
        }
        this.queued = snapshot;
        this.chain = this.chain
            .then(() => {
            const next = this.queued ?? snapshot;
            this.queued = undefined;
            return this.write(this.options.path, next, settings_1.PRIVATE_FILE_MODE);
        })
            .then(() => this.written(), (error) => this.failed(error));
        return this.chain;
    }
    written() {
        clearTimeout(this.retry);
        this.retry = undefined;
        this.retryDelayMs = settings_1.STATE_WRITE_RETRY_MS;
        if (this.writeError !== undefined) {
            this.writeError = undefined;
            this.options.log.info('state file written again');
        }
    }
    /** The disk refused a write. Paging carries on from memory, so say so and try again later. */
    failed(error) {
        const detail = (0, errors_1.describeError)(error);
        const now = this.now();
        if (this.writeError === undefined || now - this.lastErrorLogAt >= settings_1.OUTAGE_REWARN_MS) {
            this.lastErrorLogAt = now;
            this.options.log.error(`state file could not be written (${detail}); paging continues, `
                + 'but check that the Homebridge storage directory is writable and not full');
        }
        this.writeError = detail;
        if (!this.closed && this.retry === undefined && this.latest !== undefined) {
            const latest = this.latest;
            const delayMs = this.retryDelayMs;
            this.retryDelayMs = Math.min(delayMs * 2, settings_1.OUTAGE_REWARN_MS);
            this.retry = setTimeout(() => {
                this.retry = undefined;
                void this.enqueue(latest);
            }, delayMs);
            this.retry.unref();
        }
    }
    moveAside(newerVersion) {
        const aside = `${this.options.path}.corrupt-${this.now()}`;
        const what = newerVersion === undefined
            ? 'state file was unreadable'
            : `state file was written by a newer version of this plugin (state version ${newerVersion})`;
        try {
            (0, node_fs_1.renameSync)(this.options.path, aside);
            this.options.log.warn(`${what}; moved aside and starting empty: ${aside}`);
            this.pruneCorruptFiles();
        }
        catch (error) {
            this.options.log.warn(`${what} and could not be moved aside (${(0, errors_1.describeError)(error)}); starting empty`);
        }
    }
    /** Delete all but the newest {@link KEEP_CORRUPT_FILES} files that {@link moveAside} made. */
    pruneCorruptFiles() {
        const directory = (0, node_path_1.dirname)(this.options.path);
        const prefix = `${(0, node_path_1.basename)(this.options.path)}.corrupt-`;
        try {
            const stamped = (0, node_fs_1.readdirSync)(directory)
                .map((name) => ({ name, stamp: corruptStamp(name, prefix) }))
                .filter((entry) => entry.stamp !== undefined)
                .sort((a, b) => b.stamp - a.stamp);
            for (const { name } of stamped.slice(KEEP_CORRUPT_FILES)) {
                (0, node_fs_1.rmSync)((0, node_path_1.join)(directory, name), { force: true });
            }
        }
        catch (error) {
            this.options.log.debug(`old corrupt state files were not removed: ${(0, errors_1.describeError)(error)}`);
        }
    }
}
exports.StateStore = StateStore;
/** The state version a file says it has, when that is newer than this version reads. */
function newerStateVersion(raw) {
    try {
        const parsed = JSON.parse(raw);
        const version = isRecord(parsed) ? parsed.version : undefined;
        return typeof version === 'number' && Number.isInteger(version) && version > model_1.STATE_VERSION ? version : undefined;
    }
    catch {
        return undefined;
    }
}
function corruptStamp(name, prefix) {
    const stamp = Number(name.slice(prefix.length));
    return name.startsWith(prefix) && Number.isInteger(stamp) ? stamp : undefined;
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isTime(value) {
    return typeof value === 'number' && Number.isFinite(value);
}
function isTimeOrNull(value) {
    return value === null || isTime(value);
}
function everyValue(value, check) {
    return isRecord(value) && Object.values(value).every((entry) => isRecord(entry) && check(entry));
}
/**
 * Parse the state file strictly.
 *
 * One malformed record makes the whole file corrupt. Dropping just that record
 * would quietly forget an open alert; treating the file as corrupt instead
 * triggers the resolve sweep, which is safe. The fields that say nothing about
 * an alert are dropped on their own instead.
 */
function parseState(raw) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return undefined;
    }
    if (isRecord(parsed)) {
        // Files written before signal switches existed have no `switches`.
        parsed.switches ??= {};
        if (!isStoreFile(parsed.signalStore)) {
            delete parsed.signalStore;
        }
        if (!isFaultCauses(parsed.faultCauses)) {
            delete parsed.faultCauses;
        }
        if (!isOwnDeadlines(parsed.ownDeadlines)) {
            delete parsed.ownDeadlines;
        }
    }
    return isPersistedState(parsed) ? parsed : undefined;
}
function isStoreFile(value) {
    return isRecord(value) && isTime(value.ino) && isTimeOrNull(value.bornAt) && (value.since === undefined || isTime(value.since));
}
function isFaultCauses(value) {
    return Array.isArray(value) && value.every((cause) => model_1.LASTING_CAUSES.includes(cause));
}
function isOwnDeadlines(value) {
    return isRecord(value) && typeof value.bootId === 'string' && isTime(value.clockOffset)
        && Array.isArray(value.alerts) && value.alerts.every((id) => typeof id === 'string')
        && typeof value.maintenance === 'boolean';
}
/** Every field of a state this version reads, checked. */
function isPersistedState(value) {
    if (!isRecord(value) || value.version !== model_1.STATE_VERSION) {
        return false;
    }
    const { routingKeyFingerprint: fingerprint, maintenance } = value;
    const isLevelState = (entry) => typeof entry.on === 'boolean' && isTime(entry.changedAt);
    return (fingerprint === null || typeof fingerprint === 'string')
        && isRecord(maintenance)
        && typeof maintenance.on === 'boolean'
        && isTimeOrNull(maintenance.since)
        && isTimeOrNull(maintenance.until)
        && everyValue(value.levels, isLevelState)
        && everyValue(value.switches, (entry) => isLevelState(entry) && (entry.unread === undefined || entry.unread === true))
        && everyValue(value.alerts, (entry) => isTimeOrNull(entry.resolveAt))
        && everyValue(value.rowsSeen, (entry) => typeof entry.active === 'boolean'
            && (0, types_1.isSeverity)(entry.severity) && typeof entry.summary === 'string' && isTime(entry.changedAt)
            && (entry.unwritten === undefined || entry.unwritten === true)
            && (entry.waitedMs === undefined || isTime(entry.waitedMs)))
        && everyValue(value.delivered, (entry) => typeof entry.dedupKey === 'string'
            && (0, types_1.isSeverity)(entry.severity) && isTime(entry.openedAt)
            && (entry.summary === undefined || typeof entry.summary === 'string')
            && (entry.swept === undefined || entry.swept === true))
        && everyValue(value.rejected, (entry) => typeof entry.desiredHash === 'string'
            && isTime(entry.at) && typeof entry.reason === 'string');
}
