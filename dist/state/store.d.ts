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
import type { PluginLogger } from '../types';
import type { PersistedState } from './model';
/** Outcome of {@link StateStore.load}. */
export interface LoadResult {
    state: PersistedState;
    outcome: 'fresh' | 'loaded' | 'corrupt';
}
/** Construction options for {@link StateStore}. */
export interface StateStoreOptions {
    path: string;
    log: PluginLogger;
    /**
     * False in `dryRun`: delivered records, rejected records and the routing-key
     * fingerprint stay as they were loaded. A dry run must not convince a later
     * real run that an event was delivered, or that a key change was already handled.
     */
    persistDelivery: boolean;
    now?: () => number;
    write?: (path: string, value: unknown, mode: number) => Promise<void>;
}
/** SHA-256 of the routing key. The only form of the key that is ever persisted. */
export declare function fingerprintRoutingKey(routingKey: string): string;
/** Reads and writes `homebridge-pagerduty/state.json`. */
export declare class StateStore {
    private readonly options;
    private readonly now;
    private readonly write;
    private chain;
    /**
     * The snapshot the next queued write will take, while that write has not
     * started. A later save replaces it, so a burst of changes costs one write
     * after the one in progress, not one each.
     */
    private queued;
    /** The newest snapshot handed to a write, so a retry writes the latest state. */
    private latest;
    /** Why the last write failed, until one succeeds. */
    private writeError;
    private lastErrorLogAt;
    private retry;
    /** The wait before the next retry. Doubles while writes keep failing, up to an hour. */
    private retryDelayMs;
    /** Set by {@link close}: no write starts after it, so a stopped instance cannot overwrite another's file. */
    private closed;
    /** The live state a {@link saveSoon} will write, and its timer. */
    private deferredState;
    private deferred;
    /**
     * What a dry-run save puts back. Delivery and the key fingerprint are loaded
     * from disk. {@link retainDelivered} can add resolve-sweep records on top,
     * because those are work the next real start still has to do.
     */
    private diskBook;
    constructor(options: StateStoreOptions);
    /** Load the state file. Throws {@link StateUnreadableError}; see the file header. */
    load(): LoadResult;
    /**
     * Remember delivered records that a dry-run save must keep.
     *
     * Merges. A later sweep adds its own records without dropping an earlier
     * one, and a dry-run "delivery" deleting the in-memory copy does not remove
     * them: nothing was sent.
     */
    retainDelivered(delivered: PersistedState['delivered']): void;
    /** False from a failed write until a write succeeds. */
    get writable(): boolean;
    /**
     * Persist a snapshot. Writes are serialized, so the file always ends up
     * holding the most recent one. Saves that arrive while a write is in progress
     * are merged: only the newest of them is written next, because each one
     * holds the whole state. Never rejects: a failed write is logged at most
     * hourly and tried again after {@link STATE_WRITE_RETRY_MS}, doubling while
     * it keeps failing, and any later change writes the whole state again.
     */
    save(state: PersistedState): Promise<void>;
    /** Resolves once every queued write has finished. */
    flush(): Promise<void>;
    /**
     * Persist within {@link DEFERRED_SAVE_MS}, for a change that only matters
     * if nothing else writes first. Takes the live state and snapshots it when
     * the write starts, so a burst costs one write. Any {@link save} replaces it.
     */
    saveSoon(state: PersistedState): void;
    /**
     * Write a pending {@link saveSoon}, cancel a pending retry, finish every
     * queued write, and start no more. With `dropPending`, for an instance that
     * is giving the file to another one, the pending write is dropped instead.
     */
    close(options?: {
        dropPending?: boolean;
    }): Promise<void>;
    private saveDeferred;
    private enqueue;
    private written;
    /** The disk refused a write. Paging carries on from memory, so say so and try again later. */
    private failed;
    private moveAside;
    /** Delete all but the newest {@link KEEP_CORRUPT_FILES} files that {@link moveAside} made. */
    private pruneCorruptFiles;
}
/**
 * Parse the state file strictly.
 *
 * One malformed record makes the whole file corrupt. Dropping just that record
 * would quietly forget an open alert; treating the file as corrupt instead
 * triggers the resolve sweep, which is safe. The two fields that say nothing
 * about an alert are dropped on their own instead.
 */
export declare function parseState(raw: string): PersistedState | undefined;
