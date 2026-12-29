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

import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { DEFERRED_SAVE_MS, OUTAGE_REWARN_MS, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, STATE_WRITE_RETRY_MS } from '../settings'
import type { PluginLogger } from '../types'
import { isSeverity } from '../types'
import { writeJsonAtomic } from '../utils/atomic-file'
import { describeError, errorCode, StateUnreadableError } from '../utils/errors'
import { tightenToOwner } from '../utils/private-mode'
import type { PersistedState } from './model'
import { emptyState, LASTING_CAUSES, STATE_VERSION } from './model'

/** Outcome of {@link StateStore.load}. */
export interface LoadResult {
  state: PersistedState
  outcome: 'fresh' | 'loaded' | 'corrupt'
}

/** Construction options for {@link StateStore}. */
export interface StateStoreOptions {
  path: string
  log: PluginLogger
  /**
   * False in `dryRun`: delivered records, rejected records and the routing-key
   * fingerprint stay as they were loaded. A dry run must not convince a later
   * real run that an event was delivered, or that a key change was already handled.
   */
  persistDelivery: boolean
  now?: () => number
  write?: (path: string, value: unknown, mode: number) => Promise<void>
}

/**
 * Corrupt state files kept for a look afterwards. Policy: enough to compare a
 * few, and no more, because each one holds the names of the user's alerts.
 */
const KEEP_CORRUPT_FILES = 3

/** SHA-256 of the routing key. The only form of the key that is ever persisted. */
export function fingerprintRoutingKey(routingKey: string): string {
  return createHash('sha256').update(routingKey).digest('hex')
}

/** Reads and writes `homebridge-pagerduty/state.json`. */
export class StateStore {
  private readonly options: StateStoreOptions
  private readonly now: () => number
  private readonly write: (path: string, value: unknown, mode: number) => Promise<void>
  private chain: Promise<void> = Promise.resolve()
  /**
   * The snapshot the next queued write will take, while that write has not
   * started. A later save replaces it, so a burst of changes costs one write
   * after the one in progress, not one each.
   */
  private queued: PersistedState | undefined
  /** The newest snapshot handed to a write, so a retry writes the latest state. */
  private latest: PersistedState | undefined
  /** Why the last write failed, until one succeeds. */
  private writeError: string | undefined
  private lastErrorLogAt = Number.NEGATIVE_INFINITY
  private retry: ReturnType<typeof setTimeout> | undefined
  /** The wait before the next retry. Doubles while writes keep failing, up to an hour. */
  private retryDelayMs = STATE_WRITE_RETRY_MS
  /** Set by {@link close}: no write starts after it, so a stopped instance cannot overwrite another's file. */
  private closed = false
  /** The live state a {@link saveSoon} will write, and its timer. */
  private deferredState: PersistedState | undefined
  private deferred: ReturnType<typeof setTimeout> | undefined
  /**
   * What a dry-run save puts back. Delivery and the key fingerprint are loaded
   * from disk. {@link retainDelivered} can add resolve-sweep records on top,
   * because those are work the next real start still has to do.
   */
  private diskBook: Pick<PersistedState, 'delivered' | 'rejected' | 'routingKeyFingerprint'> = {
    delivered: {},
    rejected: {},
    routingKeyFingerprint: null,
  }

  constructor(options: StateStoreOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.write = options.write ?? writeJsonAtomic
  }

  /** Load the state file. Throws {@link StateUnreadableError}; see the file header. */
  load(): LoadResult {
    const directory = dirname(this.options.path)
    try {
      mkdirSync(directory, { recursive: true, mode: PRIVATE_DIR_MODE })
    } catch (error) {
      throw new StateUnreadableError('state directory could not be created', { cause: error })
    }
    try {
      if (tightenToOwner(directory, PRIVATE_DIR_MODE) === 'tightened') {
        this.options.log.info(`tightened ${directory} to owner-only`)
      }
    } catch (error) {
      // The files inside are owner-only either way, so this is not worth
      // stopping the platform for.
      this.options.log.debug(`could not tighten ${directory}: ${describeError(error)}`)
    }
    let raw: string
    try {
      raw = readFileSync(this.options.path, 'utf8')
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        return { state: emptyState(), outcome: 'fresh' }
      }
      throw new StateUnreadableError('state file could not be read', { cause: error })
    }
    const state = parseState(raw)
    if (state === undefined) {
      this.moveAside(newerStateVersion(raw))
      return { state: emptyState(), outcome: 'corrupt' }
    }
    this.diskBook = {
      delivered: { ...state.delivered },
      rejected: { ...state.rejected },
      routingKeyFingerprint: state.routingKeyFingerprint,
    }
    return { state, outcome: 'loaded' }
  }

  /**
   * Remember delivered records that a dry-run save must keep.
   *
   * Merges. A later sweep adds its own records without dropping an earlier
   * one, and a dry-run "delivery" deleting the in-memory copy does not remove
   * them: nothing was sent.
   */
  retainDelivered(delivered: PersistedState['delivered']): void {
    this.diskBook.delivered = { ...this.diskBook.delivered, ...structuredClone(delivered) }
  }

  /** False from a failed write until a write succeeds. */
  get writable(): boolean {
    return this.writeError === undefined
  }

  /**
   * Persist a snapshot. Writes are serialized, so the file always ends up
   * holding the most recent one. Saves that arrive while a write is in progress
   * are merged: only the newest of them is written next, because each one
   * holds the whole state. Never rejects: a failed write is logged at most
   * hourly and tried again after {@link STATE_WRITE_RETRY_MS}, doubling while
   * it keeps failing, and any later change writes the whole state again.
   */
  save(state: PersistedState): Promise<void> {
    clearTimeout(this.deferred)
    this.deferred = undefined
    this.deferredState = undefined
    const snapshot: PersistedState = this.options.persistDelivery
      ? structuredClone(state)
      : { ...structuredClone(state), ...structuredClone(this.diskBook) }
    return this.enqueue(snapshot)
  }

  /** Resolves once every queued write has finished. */
  flush(): Promise<void> {
    return this.chain
  }

  /**
   * Persist within {@link DEFERRED_SAVE_MS}, for a change that only matters
   * if nothing else writes first. Takes the live state and snapshots it when
   * the write starts, so a burst costs one write. Any {@link save} replaces it.
   */
  saveSoon(state: PersistedState): void {
    this.deferredState = state
    if (this.deferred === undefined && !this.closed) {
      this.deferred = setTimeout(() => {
        void this.saveDeferred()
      }, DEFERRED_SAVE_MS)
      this.deferred.unref()
    }
  }

  /**
   * Write a pending {@link saveSoon}, cancel a pending retry, finish every
   * queued write, and start no more. With `dropPending`, for an instance that
   * is giving the file to another one, the pending write is dropped instead.
   */
  close(options: { dropPending?: boolean } = {}): Promise<void> {
    if (this.deferredState !== undefined && options.dropPending !== true) {
      void this.saveDeferred()
    }
    clearTimeout(this.deferred)
    this.deferred = undefined
    this.deferredState = undefined
    this.closed = true
    clearTimeout(this.retry)
    this.retry = undefined
    return this.chain
  }

  private saveDeferred(): Promise<void> {
    const state = this.deferredState
    return state === undefined ? this.chain : this.save(state)
  }

  private enqueue(snapshot: PersistedState): Promise<void> {
    if (this.closed) {
      return this.chain
    }
    this.latest = snapshot
    clearTimeout(this.retry)
    this.retry = undefined
    if (this.queued !== undefined) {
      this.queued = snapshot
      return this.chain
    }
    this.queued = snapshot
    this.chain = this.chain
      .then(() => {
        const next = this.queued ?? snapshot
        this.queued = undefined
        return this.write(this.options.path, next, PRIVATE_FILE_MODE)
      })
      .then(() => this.written(), (error: unknown) => this.failed(error))
    return this.chain
  }

  private written(): void {
    clearTimeout(this.retry)
    this.retry = undefined
    this.retryDelayMs = STATE_WRITE_RETRY_MS
    if (this.writeError !== undefined) {
      this.writeError = undefined
      this.options.log.info('state file written again')
    }
  }

  /** The disk refused a write. Paging carries on from memory, so say so and try again later. */
  private failed(error: unknown): void {
    const detail = describeError(error)
    const now = this.now()
    if (this.writeError === undefined || now - this.lastErrorLogAt >= OUTAGE_REWARN_MS) {
      this.lastErrorLogAt = now
      this.options.log.error(`state file could not be written (${detail}); paging continues, `
        + 'but check that the Homebridge storage directory is writable and not full')
    }
    this.writeError = detail
    if (!this.closed && this.retry === undefined && this.latest !== undefined) {
      const latest = this.latest
      const delayMs = this.retryDelayMs
      this.retryDelayMs = Math.min(delayMs * 2, OUTAGE_REWARN_MS)
      this.retry = setTimeout(() => {
        this.retry = undefined
        void this.enqueue(latest)
      }, delayMs)
      this.retry.unref()
    }
  }

  private moveAside(newerVersion: number | undefined): void {
    const aside = `${this.options.path}.corrupt-${this.now()}`
    const what = newerVersion === undefined
      ? 'state file was unreadable'
      : `state file was written by a newer version of this plugin (state version ${newerVersion})`
    try {
      renameSync(this.options.path, aside)
      this.options.log.warn(`${what}; moved aside and starting empty: ${aside}`)
      this.pruneCorruptFiles()
    } catch (error) {
      this.options.log.warn(`${what} and could not be moved aside (${describeError(error)}); starting empty`)
    }
  }

  /** Delete all but the newest {@link KEEP_CORRUPT_FILES} files that {@link moveAside} made. */
  private pruneCorruptFiles(): void {
    const directory = dirname(this.options.path)
    const prefix = `${basename(this.options.path)}.corrupt-`
    try {
      const stamped = readdirSync(directory)
        .map((name) => ({ name, stamp: corruptStamp(name, prefix) }))
        .filter((entry): entry is { name: string; stamp: number } => entry.stamp !== undefined)
        .sort((a, b) => b.stamp - a.stamp)
      for (const { name } of stamped.slice(KEEP_CORRUPT_FILES)) {
        rmSync(join(directory, name), { force: true })
      }
    } catch (error) {
      this.options.log.debug(`old corrupt state files were not removed: ${describeError(error)}`)
    }
  }
}

/** The state version a file says it has, when that is newer than this version reads. */
function newerStateVersion(raw: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    const version = isRecord(parsed) ? parsed.version : undefined
    return typeof version === 'number' && Number.isInteger(version) && version > STATE_VERSION ? version : undefined
  } catch {
    return undefined
  }
}

function corruptStamp(name: string, prefix: string): number | undefined {
  const stamp = Number(name.slice(prefix.length))
  return name.startsWith(prefix) && Number.isInteger(stamp) ? stamp : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isTimeOrNull(value: unknown): value is number | null {
  return value === null || isTime(value)
}

function everyValue(value: unknown, check: (entry: Record<string, unknown>) => boolean): boolean {
  return isRecord(value) && Object.values(value).every((entry) => isRecord(entry) && check(entry))
}

/**
 * Parse the state file strictly.
 *
 * One malformed record makes the whole file corrupt. Dropping just that record
 * would quietly forget an open alert; treating the file as corrupt instead
 * triggers the resolve sweep, which is safe. The fields that say nothing about
 * an alert are dropped on their own instead.
 */
export function parseState(raw: string): PersistedState | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (isRecord(parsed)) {
    // Files written before signal switches existed have no `switches`.
    parsed.switches ??= {}
    if (!isStoreFile(parsed.signalStore)) {
      delete parsed.signalStore
    }
    if (!isFaultCauses(parsed.faultCauses)) {
      delete parsed.faultCauses
    }
    if (!isOwnDeadlines(parsed.ownDeadlines)) {
      delete parsed.ownDeadlines
    }
  }
  return isPersistedState(parsed) ? parsed : undefined
}

function isStoreFile(value: unknown): boolean {
  return isRecord(value) && isTime(value.ino) && isTimeOrNull(value.bornAt) && (value.since === undefined || isTime(value.since))
}

function isFaultCauses(value: unknown): boolean {
  return Array.isArray(value) && value.every((cause) => (LASTING_CAUSES as readonly unknown[]).includes(cause))
}

function isOwnDeadlines(value: unknown): boolean {
  return isRecord(value) && typeof value.bootId === 'string' && isTime(value.clockOffset)
    && Array.isArray(value.alerts) && value.alerts.every((id) => typeof id === 'string')
    && typeof value.maintenance === 'boolean'
}

/** Every field of a state this version reads, checked. */
function isPersistedState(value: unknown): value is PersistedState {
  if (!isRecord(value) || value.version !== STATE_VERSION) {
    return false
  }
  const { routingKeyFingerprint: fingerprint, maintenance } = value
  const isLevelState = (entry: Record<string, unknown>): boolean => typeof entry.on === 'boolean' && isTime(entry.changedAt)
  return (fingerprint === null || typeof fingerprint === 'string')
    && isRecord(maintenance)
    && typeof maintenance.on === 'boolean'
    && isTimeOrNull(maintenance.since)
    && isTimeOrNull(maintenance.until)
    && everyValue(value.levels, isLevelState)
    && everyValue(value.switches, (entry) => isLevelState(entry) && (entry.unread === undefined || entry.unread === true))
    && everyValue(value.alerts, (entry) => isTimeOrNull(entry.resolveAt))
    && everyValue(value.rowsSeen, (entry) => typeof entry.active === 'boolean'
      && isSeverity(entry.severity) && typeof entry.summary === 'string' && isTime(entry.changedAt)
      && (entry.unwritten === undefined || entry.unwritten === true)
      && (entry.waitedMs === undefined || isTime(entry.waitedMs)))
    && everyValue(value.delivered, (entry) => typeof entry.dedupKey === 'string'
      && isSeverity(entry.severity) && isTime(entry.openedAt)
      && (entry.summary === undefined || typeof entry.summary === 'string')
      && (entry.swept === undefined || entry.swept === true))
    && everyValue(value.rejected, (entry) => typeof entry.desiredHash === 'string'
      && isTime(entry.at) && typeof entry.reason === 'string')
}
