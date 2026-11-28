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

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { LOCK_STALE_MS, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from '../settings'
import { errorCode } from '../utils/errors'

/** Who holds the lock, as the file says. */
export interface LockHolder {
  pid: number
  heartbeatAt: number
}

/** Outcome of {@link InstanceLock.acquire}. */
export type LockResult = { held: true } | { held: false; holder: LockHolder }

/** Construction options for {@link InstanceLock}. */
export interface InstanceLockOptions {
  path: string
  pid?: number
  now?: () => number
  /** Whether a process exists. Injectable so tests need no second process. */
  isAlive?: (pid: number) => boolean
}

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
  private readonly now: () => number
  private readonly isAlive: (pid: number) => boolean
  private held = false

  constructor(options: InstanceLockOptions) {
    this.path = options.path
    this.pid = options.pid ?? process.pid
    this.now = options.now ?? Date.now
    this.isAlive = options.isAlive ?? isProcessAlive
  }

  /** Take the lock unless a live, recent owner has it. Throws only on a file system error. */
  acquire(): LockResult {
    mkdirSync(dirname(this.path), { recursive: true, mode: PRIVATE_DIR_MODE })
    const holder = this.read()
    if (holder !== undefined && holder.pid !== this.pid && this.isLive(holder)) {
      return { held: false, holder }
    }
    this.write()
    this.held = true
    return { held: true }
  }

  /**
   * Refresh the heartbeat. Returns the other owner when the file now names
   * one, which happens only when two instances started at the same moment.
   * The file is then left alone rather than fought over.
   */
  heartbeat(): LockHolder | undefined {
    if (!this.held) {
      return undefined
    }
    const holder = this.read()
    if (holder !== undefined && holder.pid !== this.pid) {
      return holder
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
      if (this.read()?.pid === this.pid) {
        rmSync(this.path, { force: true })
      }
    } catch {
      // The next start treats a leftover file from this pid as stale.
    }
  }

  private isLive(holder: LockHolder): boolean {
    return this.now() - holder.heartbeatAt < LOCK_STALE_MS && this.isAlive(holder.pid)
  }

  /** The holder the file names, or undefined when there is no usable file. */
  private read(): LockHolder | undefined {
    let raw: string
    try {
      raw = readFileSync(this.path, 'utf8')
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        return undefined
      }
      throw error
    }
    try {
      const parsed = JSON.parse(raw) as Partial<LockHolder> | null
      const { pid, heartbeatAt } = parsed ?? {}
      return Number.isInteger(pid) && typeof heartbeatAt === 'number' && Number.isFinite(heartbeatAt)
        ? { pid: pid as number, heartbeatAt }
        : undefined
    } catch {
      return undefined
    }
  }

  /** Replace the file in one rename, so a reader never sees half of it. */
  private write(): void {
    const temp = `${this.path}.${this.pid}.tmp`
    const holder: LockHolder = { pid: this.pid, heartbeatAt: this.now() }
    writeFileSync(temp, `${JSON.stringify(holder)}\n`, { mode: PRIVATE_FILE_MODE })
    renameSync(temp, this.path)
  }
}
