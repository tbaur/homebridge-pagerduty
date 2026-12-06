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
/** Who holds the lock, as the file says. */
export interface LockHolder {
    pid: number;
    /** Absent in a file that predates host tracking; read as this host. */
    host?: string;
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
    host?: string;
    now?: () => number;
    /** Whether a process exists on this host. Injectable so tests need no second process. */
    isAlive?: (pid: number) => boolean;
}
/** True while a process with this pid exists, including one owned by another user. */
export declare function isProcessAlive(pid: number): boolean;
/** The lock file for one storage directory. Every method is synchronous and small. */
export declare class InstanceLock {
    private readonly path;
    private readonly pid;
    private readonly host;
    private readonly now;
    private readonly isAlive;
    private held;
    private writtenAt;
    constructor(options: InstanceLockOptions);
    /** True from a successful {@link acquire} until {@link release}, or until a heartbeat finds another owner. */
    get isHeld(): boolean;
    /** Take the lock unless a live, recent owner has it. Throws only on a file system error. */
    acquire(): LockResult;
    /**
     * Check the lock while holding it, and refresh it when it is due. Returns
     * the other owner when the file now names one: two instances raced for a
     * stale lock, and this one lost. The caller then steps back.
     */
    heartbeat(): LockHolder | undefined;
    /** Remove the file if it is still this instance's. Never throws. */
    release(): void;
    private taken;
    /** This host and pid. A pid on this host that is not this process cannot be this lock's owner. */
    private isMine;
    /**
     * A recent heartbeat from a process that exists. A heartbeat from the future
     * (the clock moved back) counts as stale, as an old one does. On another host
     * the pid cannot be checked, so the heartbeat decides alone.
     */
    private isLive;
    private read;
    private contents;
    /** Create the file only if there is none. A hard link fails when the name exists. */
    private create;
    /** Replace the file in one rename, so a reader never sees half of it. */
    private write;
    /**
     * A new name for every write. Containers that share the directory often run
     * the plugin under the same pid, and with a shared name one would link or
     * rename the other's file and both would think they hold the lock. The host
     * and pid only tell a reader whose leftover file it is.
     */
    private tempPath;
}
