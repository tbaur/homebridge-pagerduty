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
/** Who holds the lock, as the file says. */
export interface LockHolder {
    pid: number;
    heartbeatAt: number;
}
/** Outcome of {@link InstanceLock.acquire}. */
export type LockResult = {
    held: true;
} | {
    held: false;
    holder: LockHolder;
};
/** Construction options for {@link InstanceLock}. */
export interface InstanceLockOptions {
    path: string;
    pid?: number;
    now?: () => number;
    /** Whether a process exists. Injectable so tests need no second process. */
    isAlive?: (pid: number) => boolean;
}
/** True while a process with this pid exists, including one owned by another user. */
export declare function isProcessAlive(pid: number): boolean;
/** The lock file for one storage directory. Every method is synchronous and small. */
export declare class InstanceLock {
    private readonly path;
    private readonly pid;
    private readonly now;
    private readonly isAlive;
    private held;
    constructor(options: InstanceLockOptions);
    /** Take the lock unless a live, recent owner has it. Throws only on a file system error. */
    acquire(): LockResult;
    /**
     * Refresh the heartbeat. Returns the other owner when the file now names
     * one, which happens only when two instances started at the same moment.
     * The file is then left alone rather than fought over.
     */
    heartbeat(): LockHolder | undefined;
    /** Remove the file if it is still this instance's. Never throws. */
    release(): void;
    private isLive;
    /** The holder the file names, or undefined when there is no usable file. */
    private read;
    /** Replace the file in one rename, so a reader never sees half of it. */
    private write;
}
