"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview One running instance per storage directory.
 *
 * Two child bridges that both run this plugin would share one state file, and
 * each would overwrite what the other recorded as delivered. Homebridge only
 * prevents that inside one process, so the platform takes this lock before it
 * touches state.
 *
 * The lock is a small file naming its owner (host and pid) and when the owner
 * last refreshed it. It is held while the owner is alive *and* its heartbeat
 * is recent:
 *
 * - A crashed owner leaves the file behind, and its pid may since belong to an
 *   unrelated process. The heartbeat stops, so the lock goes stale.
 * - A pid means something only on its own host, so an owner on another host
 *   (another container sharing the volume) is judged by its heartbeat alone.
 * - A clean restart releases the file, and a crash that frees the pid is
 *   noticed at once, so in the usual cases nobody waits for the heartbeat.
 *
 * A new file is created with a hard link, which fails if the file appeared in
 * the meantime, so two instances starting together cannot both create it. A
 * stale file is replaced, which two instances can still race; the platform
 * re-checks the owner on a timer and the one that lost steps back.
 *
 * The cost of a wrong "held" is a delay, never a lost page for good: the
 * platform waits and retries, and a stale heartbeat always lets it in.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.InstanceLock = void 0;
exports.isProcessAlive = isProcessAlive;
const node_crypto_1 = require("node:crypto");
const node_fs_1 = require("node:fs");
const node_os_1 = require("node:os");
const node_path_1 = require("node:path");
const settings_1 = require("../settings");
const errors_1 = require("../utils/errors");
/** Attempts at creating the file before giving up on a file that keeps changing. */
const MAX_ACQUIRE_ATTEMPTS = 3;
/** Longest host name kept in a temporary file's name, so the name stays within file system limits. */
const MAX_TEMP_HOST_LENGTH = 64;
/** True while a process with this pid exists, including one owned by another user. */
function isProcessAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        // EPERM: it exists but belongs to someone else. Anything but ESRCH is
        // treated as alive, because a wrong "alive" only costs a wait.
        return (0, errors_1.errorCode)(error) !== 'ESRCH';
    }
}
/** The lock file for one storage directory. Every method is synchronous and small. */
class InstanceLock {
    path;
    pid;
    host;
    now;
    isAlive;
    held = false;
    writtenAt = 0;
    constructor(options) {
        this.path = options.path;
        this.pid = options.pid ?? process.pid;
        this.host = options.host ?? (0, node_os_1.hostname)();
        this.now = options.now ?? Date.now;
        this.isAlive = options.isAlive ?? isProcessAlive;
    }
    /** True from a successful {@link acquire} until {@link release}, or until a heartbeat finds another owner. */
    get isHeld() {
        return this.held;
    }
    /** Take the lock unless a live, recent owner has it. Throws only on a file system error. */
    acquire() {
        (0, node_fs_1.mkdirSync)((0, node_path_1.dirname)(this.path), { recursive: true, mode: settings_1.PRIVATE_DIR_MODE });
        for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
            const file = this.read();
            if (file === 'missing') {
                if (this.create()) {
                    return this.taken();
                }
                // Someone created it between the read and the link; judge theirs.
                continue;
            }
            if (file !== 'unreadable' && !this.isMine(file) && this.isLive(file)) {
                return { held: false, holder: file };
            }
            this.write();
            return this.taken();
        }
        throw new Error('the instance lock kept changing while it was being taken');
    }
    /**
     * Check the lock while holding it, and refresh it when it is due. Returns
     * the other owner when the file now names one: two instances raced for a
     * stale lock, and this one lost. The caller then steps back.
     */
    heartbeat() {
        if (!this.held) {
            return undefined;
        }
        const file = this.read();
        if (file !== 'missing' && file !== 'unreadable' && !this.isMine(file)) {
            this.held = false;
            return file;
        }
        if (file !== 'missing' && file !== 'unreadable' && this.now() - this.writtenAt < settings_1.LOCK_REFRESH_MS) {
            return undefined;
        }
        this.write();
        return undefined;
    }
    /** Remove the file if it is still this instance's. Never throws. */
    release() {
        if (!this.held) {
            return;
        }
        this.held = false;
        try {
            const file = this.read();
            if (file !== 'missing' && file !== 'unreadable' && this.isMine(file)) {
                (0, node_fs_1.rmSync)(this.path, { force: true });
            }
        }
        catch {
            // A file left behind names this host and pid, which the next start on
            // this host takes over at once.
        }
    }
    taken() {
        this.held = true;
        return { held: true };
    }
    /** This host and pid. A pid on this host that is not this process cannot be this lock's owner. */
    isMine(holder) {
        return holder.pid === this.pid && (holder.host ?? this.host) === this.host;
    }
    /**
     * A recent heartbeat from a process that exists. A heartbeat from the future
     * (the clock moved back) counts as stale, as an old one does. On another host
     * the pid cannot be checked, so the heartbeat decides alone.
     */
    isLive(holder) {
        if (Math.abs(this.now() - holder.heartbeatAt) >= settings_1.LOCK_STALE_MS) {
            return false;
        }
        return (holder.host ?? this.host) !== this.host || this.isAlive(holder.pid);
    }
    read() {
        let raw;
        try {
            raw = (0, node_fs_1.readFileSync)(this.path, 'utf8');
        }
        catch (error) {
            if ((0, errors_1.errorCode)(error) === 'ENOENT') {
                return 'missing';
            }
            throw error;
        }
        try {
            const parsed = JSON.parse(raw);
            const { pid, host, heartbeatAt } = parsed ?? {};
            if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
                return 'unreadable';
            }
            if (typeof heartbeatAt !== 'number' || !Number.isFinite(heartbeatAt)) {
                return 'unreadable';
            }
            return typeof host === 'string' ? { pid, host, heartbeatAt } : { pid, heartbeatAt };
        }
        catch {
            return 'unreadable';
        }
    }
    contents() {
        const holder = { pid: this.pid, host: this.host, heartbeatAt: this.now() };
        return `${JSON.stringify(holder)}\n`;
    }
    /** Create the file only if there is none. A hard link fails when the name exists. */
    create() {
        const temp = this.tempPath();
        try {
            (0, node_fs_1.writeFileSync)(temp, this.contents(), { mode: settings_1.PRIVATE_FILE_MODE });
            (0, node_fs_1.linkSync)(temp, this.path);
            this.writtenAt = this.now();
            return true;
        }
        catch (error) {
            if ((0, errors_1.errorCode)(error) === 'EEXIST') {
                return false;
            }
            throw error;
        }
        finally {
            (0, node_fs_1.rmSync)(temp, { force: true });
        }
    }
    /** Replace the file in one rename, so a reader never sees half of it. */
    write() {
        const temp = this.tempPath();
        try {
            (0, node_fs_1.writeFileSync)(temp, this.contents(), { mode: settings_1.PRIVATE_FILE_MODE });
            (0, node_fs_1.renameSync)(temp, this.path);
            this.writtenAt = this.now();
        }
        catch (error) {
            (0, node_fs_1.rmSync)(temp, { force: true });
            throw error;
        }
    }
    /**
     * A new name for every write. Containers that share the directory often run
     * the plugin under the same pid, and with a shared name one would link or
     * rename the other's file and both would think they hold the lock. The host
     * and pid only tell a reader whose leftover file it is.
     */
    tempPath() {
        const host = this.host.replace(/[^A-Za-z0-9.-]/g, '_').slice(0, MAX_TEMP_HOST_LENGTH);
        return `${this.path}.${host}.${this.pid}.${(0, node_crypto_1.randomUUID)()}.tmp`;
    }
}
exports.InstanceLock = InstanceLock;
