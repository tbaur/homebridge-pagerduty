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
 * The lock is a small file holding the owner's pid and a heartbeat time. It is
 * held while that pid is alive *and* its heartbeat is recent. Either test alone
 * is not enough:
 *
 * - A crashed owner leaves the file behind, and its pid may since belong to an
 *   unrelated process. The heartbeat stops, so the lock goes stale.
 * - A clean restart releases the file, and a crash that frees the pid is
 *   noticed at once, so in the usual cases nobody waits for the heartbeat.
 *
 * The cost of a wrong "held" is a delay, never a lost page for good: the
 * platform waits and retries, and a stale heartbeat always lets it in.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.InstanceLock = void 0;
exports.isProcessAlive = isProcessAlive;
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const settings_1 = require("../settings");
const errors_1 = require("../utils/errors");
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
    now;
    isAlive;
    held = false;
    constructor(options) {
        this.path = options.path;
        this.pid = options.pid ?? process.pid;
        this.now = options.now ?? Date.now;
        this.isAlive = options.isAlive ?? isProcessAlive;
    }
    /** Take the lock unless a live, recent owner has it. Throws only on a file system error. */
    acquire() {
        (0, node_fs_1.mkdirSync)((0, node_path_1.dirname)(this.path), { recursive: true, mode: settings_1.PRIVATE_DIR_MODE });
        const holder = this.read();
        if (holder !== undefined && holder.pid !== this.pid && this.isLive(holder)) {
            return { held: false, holder };
        }
        this.write();
        this.held = true;
        return { held: true };
    }
    /**
     * Refresh the heartbeat. Returns the other owner when the file now names
     * one, which happens only when two instances started at the same moment.
     * The file is then left alone rather than fought over.
     */
    heartbeat() {
        if (!this.held) {
            return undefined;
        }
        const holder = this.read();
        if (holder !== undefined && holder.pid !== this.pid) {
            return holder;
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
            if (this.read()?.pid === this.pid) {
                (0, node_fs_1.rmSync)(this.path, { force: true });
            }
        }
        catch {
            // The next start treats a leftover file from this pid as stale.
        }
    }
    isLive(holder) {
        return this.now() - holder.heartbeatAt < settings_1.LOCK_STALE_MS && this.isAlive(holder.pid);
    }
    /** The holder the file names, or undefined when there is no usable file. */
    read() {
        let raw;
        try {
            raw = (0, node_fs_1.readFileSync)(this.path, 'utf8');
        }
        catch (error) {
            if ((0, errors_1.errorCode)(error) === 'ENOENT') {
                return undefined;
            }
            throw error;
        }
        try {
            const parsed = JSON.parse(raw);
            const { pid, heartbeatAt } = parsed ?? {};
            return Number.isInteger(pid) && typeof heartbeatAt === 'number' && Number.isFinite(heartbeatAt)
                ? { pid: pid, heartbeatAt }
                : undefined;
        }
        catch {
            return undefined;
        }
    }
    /** Replace the file in one rename, so a reader never sees half of it. */
    write() {
        const temp = `${this.path}.${this.pid}.tmp`;
        const holder = { pid: this.pid, heartbeatAt: this.now() };
        (0, node_fs_1.writeFileSync)(temp, `${JSON.stringify(holder)}\n`, { mode: settings_1.PRIVATE_FILE_MODE });
        (0, node_fs_1.renameSync)(temp, this.path);
    }
}
exports.InstanceLock = InstanceLock;
