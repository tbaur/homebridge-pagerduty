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

import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'

import { LOCK_REFRESH_MS, LOCK_STALE_MS, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from '../settings'
import { errorCode } from '../utils/errors'

/** Who holds the lock, as the file says. */
export interface LockHolder {
  pid: number
  /** Absent in a file that predates host tracking; read as this host. */
  host?: string
  heartbeatAt: number
}

/** Outcome of {@link InstanceLock.acquire}. */
export type LockResult = { held: true } | { held: false; holder: LockHolder }

/** Construction options for {@link InstanceLock}. */
export interface InstanceLockOptions {
  path: string
  pid?: number
  host?: string
  now?: () => number
  /** Whether a process exists on this host. Injectable so tests need no second process. */
  isAlive?: (pid: number) => boolean
}

/** What the lock file holds: an owner, nothing, or something that is not a lock. */
type LockFile = LockHolder | 'missing' | 'unreadable'

/** Attempts at creating the file before giving up on a file that keeps changing. */
const MAX_ACQUIRE_ATTEMPTS = 3

/** Longest host name kept in a temporary file's name, so the name stays within file system limits. */
const MAX_TEMP_HOST_LENGTH = 64

/** True while a process with this pid exists, including one owned by another user. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: it exists but belongs to someone else. Anything but ESRCH is
    // treated as alive, because a wrong "alive" only costs a wait.
    return errorCode(error) !== 'ESRCH'
  }
}

/** The lock file for one storage directory. Every method is synchronous and small. */
export class InstanceLock {
  private readonly path: string
  private readonly pid: number
  private readonly host: string
  private readonly now: () => number
  private readonly isAlive: (pid: number) => boolean
  private held = false
  private writtenAt = 0

  constructor(options: InstanceLockOptions) {
    this.path = options.path
    this.pid = options.pid ?? process.pid
    this.host = options.host ?? hostname()
    this.now = options.now ?? Date.now
    this.isAlive = options.isAlive ?? isProcessAlive
  }

  /** True from a successful {@link acquire} until {@link release}, or until a heartbeat finds another owner. */
  get isHeld(): boolean {
    return this.held
  }

  /** Take the lock unless a live, recent owner has it. Throws only on a file system error. */
  acquire(): LockResult {
    mkdirSync(dirname(this.path), { recursive: true, mode: PRIVATE_DIR_MODE })
    for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
      const file = this.read()
      if (file === 'missing') {
        if (this.create()) {
          return this.taken()
        }
        // Someone created it between the read and the link; judge theirs.
        continue
      }
      if (file !== 'unreadable' && !this.isMine(file) && this.isLive(file)) {
        return { held: false, holder: file }
      }
      this.write()
      return this.taken()
    }
    throw new Error('the instance lock kept changing while it was being taken')
  }

  /**
   * Check the lock while holding it, and refresh it when it is due. Returns
   * the other owner when the file now names one: two instances raced for a
   * stale lock, and this one lost. The caller then steps back.
   */
  heartbeat(): LockHolder | undefined {
    if (!this.held) {
      return undefined
    }
    const file = this.read()
    if (file !== 'missing' && file !== 'unreadable' && !this.isMine(file)) {
      this.held = false
      return file
    }
    if (file !== 'missing' && file !== 'unreadable' && this.now() - this.writtenAt < LOCK_REFRESH_MS) {
      return undefined
    }
    this.write()
    return undefined
  }

  /** Remove the file if it is still this instance's. Never throws. */
  release(): void {
    if (!this.held) {
      return
    }
    this.held = false
    try {
      const file = this.read()
      if (file !== 'missing' && file !== 'unreadable' && this.isMine(file)) {
        rmSync(this.path, { force: true })
      }
    } catch {
      // A file left behind names this host and pid, which the next start on
      // this host takes over at once.
    }
  }

  private taken(): LockResult {
    this.held = true
    return { held: true }
  }

  /** This host and pid. A pid on this host that is not this process cannot be this lock's owner. */
  private isMine(holder: LockHolder): boolean {
    return holder.pid === this.pid && (holder.host ?? this.host) === this.host
  }

  /**
   * A recent heartbeat from a process that exists. A heartbeat from the future
   * (the clock moved back) counts as stale, as an old one does. On another host
   * the pid cannot be checked, so the heartbeat decides alone.
   */
  private isLive(holder: LockHolder): boolean {
    if (Math.abs(this.now() - holder.heartbeatAt) >= LOCK_STALE_MS) {
      return false
    }
    return (holder.host ?? this.host) !== this.host || this.isAlive(holder.pid)
  }

  private read(): LockFile {
    let raw: string
    try {
      raw = readFileSync(this.path, 'utf8')
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        return 'missing'
      }
      throw error
    }
    try {
      const parsed = JSON.parse(raw) as Partial<Record<keyof LockHolder, unknown>> | null
      const { pid, host, heartbeatAt } = parsed ?? {}
      if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
        return 'unreadable'
      }
      if (typeof heartbeatAt !== 'number' || !Number.isFinite(heartbeatAt)) {
        return 'unreadable'
      }
      return typeof host === 'string' ? { pid, host, heartbeatAt } : { pid, heartbeatAt }
    } catch {
      return 'unreadable'
    }
  }

  private contents(): string {
    const holder: LockHolder = { pid: this.pid, host: this.host, heartbeatAt: this.now() }
    return `${JSON.stringify(holder)}\n`
  }

  /** Create the file only if there is none. A hard link fails when the name exists. */
  private create(): boolean {
    const temp = this.tempPath()
    try {
      writeFileSync(temp, this.contents(), { mode: PRIVATE_FILE_MODE })
      linkSync(temp, this.path)
      this.writtenAt = this.now()
      return true
    } catch (error) {
      if (errorCode(error) === 'EEXIST') {
        return false
      }
      throw error
    } finally {
      rmSync(temp, { force: true })
    }
  }

  /** Replace the file in one rename, so a reader never sees half of it. */
  private write(): void {
    const temp = this.tempPath()
    try {
      writeFileSync(temp, this.contents(), { mode: PRIVATE_FILE_MODE })
      renameSync(temp, this.path)
      this.writtenAt = this.now()
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    }
  }

  /**
   * A new name for every write. Containers that share the directory often run
   * the plugin under the same pid, and with a shared name one would link or
   * rename the other's file and both would think they hold the lock. The host
   * and pid only tell a reader whose leftover file it is.
   */
  private tempPath(): string {
    const host = this.host.replace(/[^A-Za-z0-9.-]/g, '_').slice(0, MAX_TEMP_HOST_LENGTH)
    return `${this.path}.${host}.${this.pid}.${randomUUID()}.tmp`
  }
}
