/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The instance lock decides whether this plugin may touch its state file. A
 * wrong "free" lets two instances corrupt it; a wrong "held" stops paging, so
 * every way the lock can be held is pinned here with the way it goes stale.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LOCK_STALE_MS } from '../../../src/settings'
import { InstanceLock, isProcessAlive, type InstanceLockOptions } from '../../../src/state/instance-lock'

let dir: string
let path: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pd-lock-'))
  path = join(dir, 'homebridge-pagerduty', 'instance.lock')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function lock(overrides: Partial<InstanceLockOptions> = {}): InstanceLock {
  return new InstanceLock({ path, pid: 100, now: () => 1_000_000, isAlive: () => true, ...overrides })
}

function holder(): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

describe('InstanceLock', () => {
  it('takes a free lock, owner-only, and releases it', () => {
    const subject = lock()

    expect(subject.acquire()).toEqual({ held: true })
    expect(holder()).toEqual({ pid: 100, heartbeatAt: 1_000_000 })
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600)
    }

    subject.release()
    expect(() => statSync(path)).toThrow()
  })

  it('waits for a live owner with a recent heartbeat', () => {
    lock({ pid: 200 }).acquire()

    expect(lock().acquire()).toEqual({ held: false, holder: { pid: 200, heartbeatAt: 1_000_000 } })
    expect(holder()).toEqual({ pid: 200, heartbeatAt: 1_000_000 })
  })

  it('takes the lock from an owner whose process is gone', () => {
    lock({ pid: 200 }).acquire()

    expect(lock({ isAlive: (pid) => pid !== 200 }).acquire()).toEqual({ held: true })
  })

  it('takes the lock from a live pid whose heartbeat stopped, because that pid may be reused', () => {
    lock({ pid: 200, now: () => 1_000_000 - LOCK_STALE_MS }).acquire()

    expect(lock().acquire()).toEqual({ held: true })
    expect(holder()).toEqual({ pid: 100, heartbeatAt: 1_000_000 })
  })

  it('takes a lock that names its own pid, or that cannot be read', () => {
    lock().acquire()
    expect(lock().acquire()).toEqual({ held: true })

    writeFileSync(path, 'not json')
    expect(lock().acquire()).toEqual({ held: true })
    writeFileSync(path, '{"pid":"x"}')
    expect(lock().acquire()).toEqual({ held: true })
    writeFileSync(path, 'null')
    expect(lock().acquire()).toEqual({ held: true })
  })

  it('refreshes the heartbeat, and reports another owner instead of overwriting it', () => {
    let now = 1_000_000
    const subject = lock({ now: () => now })
    expect(subject.heartbeat()).toBeUndefined()
    subject.acquire()

    now += 30_000
    expect(subject.heartbeat()).toBeUndefined()
    expect(holder()).toEqual({ pid: 100, heartbeatAt: 1_030_000 })

    writeFileSync(path, JSON.stringify({ pid: 200, heartbeatAt: now }))
    expect(subject.heartbeat()).toEqual({ pid: 200, heartbeatAt: 1_030_000 })
    expect(holder()).toEqual({ pid: 200, heartbeatAt: 1_030_000 })
  })

  it('leaves another owner\'s file alone on release, and releases only once', () => {
    const subject = lock()
    subject.acquire()
    writeFileSync(path, JSON.stringify({ pid: 200, heartbeatAt: 1 }))

    subject.release()
    subject.release()

    expect(holder()).toEqual({ pid: 200, heartbeatAt: 1 })
  })

  it('reports a file system error to the caller', () => {
    writeFileSync(join(dir, 'homebridge-pagerduty'), 'in the way')

    expect(() => lock().acquire()).toThrow()
  })

  it('reports a lock file it cannot read, rather than treating it as free', () => {
    mkdirSync(path, { recursive: true })

    expect(() => lock().acquire()).toThrow()
  })
})

describe('isProcessAlive', () => {
  it('knows this process is alive and a pid that cannot exist is not', () => {
    expect(isProcessAlive(process.pid)).toBe(true)
    expect(isProcessAlive(2 ** 22 + 12_345)).toBe(false)
  })

  it('counts a process owned by another user as alive', () => {
    if (process.platform !== 'win32') {
      expect(isProcessAlive(1)).toBe(true)
    }
  })
})
