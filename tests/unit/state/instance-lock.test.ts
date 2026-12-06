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

// The module object itself, not a namespace copy, so a spy reaches the code under test.
import fs = require('node:fs')
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LOCK_REFRESH_MS, LOCK_STALE_MS } from '../../../src/settings'
import { InstanceLock, isProcessAlive, type InstanceLockOptions } from '../../../src/state/instance-lock'

const NOW = 1_800_000_000_000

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
  return new InstanceLock({ path, pid: 100, host: 'host-a', now: () => NOW, isAlive: () => true, ...overrides })
}

function holder(): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function writeHolder(value: unknown): void {
  mkdirSync(join(dir, 'homebridge-pagerduty'), { recursive: true })
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
}

/** What follows the lock's path in each temporary file the spy saw written. */
function tempNames(write: jest.SpiedFunction<typeof fs.writeFileSync>): string[] {
  return write.mock.calls.map(([target]) => {
    const name = String(target)
    expect(name.startsWith(`${path}.`)).toBe(true)
    return name.slice(path.length)
  })
}

function code(name: string): Error {
  return Object.assign(new Error(name), { code: name })
}

describe('InstanceLock: taking the lock', () => {
  it('takes a free lock, owner-only, naming its host and pid, and releases it', () => {
    const subject = lock()
    expect(subject.isHeld).toBe(false)

    expect(subject.acquire()).toEqual({ held: true })
    expect(subject.isHeld).toBe(true)
    expect(holder()).toEqual({ pid: 100, host: 'host-a', heartbeatAt: NOW })
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600)
    }

    subject.release()
    expect(subject.isHeld).toBe(false)
    expect(() => statSync(path)).toThrow()
    expect(readdirSync(join(dir, 'homebridge-pagerduty'))).toEqual([])
  })

  it('waits for a live owner on this host with a recent heartbeat', () => {
    lock({ pid: 200 }).acquire()
    const subject = lock()

    expect(subject.acquire()).toEqual({ held: false, holder: { pid: 200, host: 'host-a', heartbeatAt: NOW } })
    expect(subject.isHeld).toBe(false)
    expect(holder()).toEqual({ pid: 200, host: 'host-a', heartbeatAt: NOW })
  })

  it('takes the lock from an owner on this host whose process is gone', () => {
    lock({ pid: 200 }).acquire()

    expect(lock({ isAlive: (pid) => pid !== 200 }).acquire()).toEqual({ held: true })
  })

  it('takes the lock from a live pid whose heartbeat stopped, because that pid may be reused', () => {
    lock({ pid: 200, now: () => NOW - LOCK_STALE_MS }).acquire()

    expect(lock().acquire()).toEqual({ held: true })
    expect(holder()).toEqual({ pid: 100, host: 'host-a', heartbeatAt: NOW })
  })

  it('treats a heartbeat from the future as stale, so a clock moved back cannot block a start', () => {
    lock({ pid: 200, now: () => NOW + LOCK_STALE_MS }).acquire()

    expect(lock().acquire()).toEqual({ held: true })
  })

  it('takes a lock naming its own host and pid, which a crash and restart leaves behind', () => {
    lock().acquire()

    expect(lock().acquire()).toEqual({ held: true })
  })

  it('judges an owner on another host by its heartbeat alone, even when the pids match', () => {
    const isAlive = jest.fn(() => false)
    lock({ host: 'host-b' }).acquire()

    expect(lock({ isAlive }).acquire()).toEqual({ held: false, holder: { pid: 100, host: 'host-b', heartbeatAt: NOW } })
    expect(isAlive).not.toHaveBeenCalled()

    expect(lock({ isAlive, now: () => NOW + LOCK_STALE_MS }).acquire()).toEqual({ held: true })
  })

  it('reads a lock without a host as this host\'s', () => {
    writeHolder({ pid: 200, heartbeatAt: NOW })

    expect(lock().acquire()).toEqual({ held: false, holder: { pid: 200, heartbeatAt: NOW } })
    expect(lock({ pid: 200 }).acquire()).toEqual({ held: true })
  })

  it.each([['not json'], ['{"pid":"x","heartbeatAt":1}'], ['{"pid":0,"heartbeatAt":1}'], ['{"pid":-1,"heartbeatAt":1}'], ['{"pid":5}'], ['null'], ['7']])(
    'takes over a lock file it cannot read: %s',
    (contents) => {
      writeHolder(contents)

      expect(lock().acquire()).toEqual({ held: true })
      expect(holder()).toEqual({ pid: 100, host: 'host-a', heartbeatAt: NOW })
    },
  )
})

describe('InstanceLock: two instances at once', () => {
  it('lets only one create the file: the other finds it and waits', () => {
    const link = jest.spyOn(fs, 'linkSync').mockImplementationOnce((_existing, target) => {
      writeFileSync(target, JSON.stringify({ pid: 200, host: 'host-a', heartbeatAt: NOW }))
      throw code('EEXIST')
    })

    expect(lock().acquire()).toEqual({ held: false, holder: { pid: 200, host: 'host-a', heartbeatAt: NOW } })
    expect(link).toHaveBeenCalledTimes(1)
    expect(readdirSync(join(dir, 'homebridge-pagerduty'))).toEqual(['instance.lock'])
  })

  it('gives up with an error when the file keeps appearing and vanishing', () => {
    jest.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw code('EEXIST')
    })

    expect(() => lock().acquire()).toThrow('the instance lock kept changing while it was being taken')
  })

  it('names each temporary file after its host and pid, and makes it unique', () => {
    const write = jest.spyOn(fs, 'writeFileSync')
    const first = lock()
    first.acquire()
    first.release()
    const otherHost = lock({ host: 'host-b' })
    otherHost.acquire()
    otherHost.release()
    lock().acquire()

    const temps = tempNames(write)
    expect(temps).toHaveLength(3)
    expect(temps[0]).toMatch(/^\.host-a\.100\.[0-9a-f-]{36}\.tmp$/)
    expect(temps[1]).toMatch(/^\.host-b\.100\.[0-9a-f-]{36}\.tmp$/)
    expect(temps[2]).toMatch(/^\.host-a\.100\.[0-9a-f-]{36}\.tmp$/)
    expect(new Set(temps).size).toBe(3)
  })

  it('keeps a host name that is not safe in a file name out of the temporary file\'s name', () => {
    const host = `../${'x'.repeat(300)}`
    const write = jest.spyOn(fs, 'writeFileSync')

    expect(lock({ host }).acquire()).toEqual({ held: true })
    expect(holder()).toEqual({ pid: 100, host, heartbeatAt: NOW })
    expect(tempNames(write)).toEqual([expect.stringMatching(/^\.\.\._x{61}\.100\.[0-9a-f-]{36}\.tmp$/)])
  })

  it('lets one of two containers with the same pid take the lock while the other waits', () => {
    // The other container writes its temporary file and links it while this
    // one sits between writing its own and linking it.
    const other = lock({ host: 'host-b' })
    const write = jest.spyOn(fs, 'writeFileSync').mockImplementationOnce((...args) => {
      write.mockRestore()
      fs.writeFileSync(...args)
      expect(other.acquire()).toEqual({ held: true })
    })

    expect(lock().acquire()).toEqual({ held: false, holder: { pid: 100, host: 'host-b', heartbeatAt: NOW } })
    expect(holder()).toEqual({ pid: 100, host: 'host-b', heartbeatAt: NOW })
    expect(readdirSync(join(dir, 'homebridge-pagerduty'))).toEqual(['instance.lock'])
  })

  it('reports a file system that cannot link, and leaves no temporary file', () => {
    jest.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw code('ENOTSUP')
    })

    expect(() => lock().acquire()).toThrow('ENOTSUP')
    expect(readdirSync(join(dir, 'homebridge-pagerduty'))).toEqual([])
  })

  it('leaves no temporary file when replacing a stale lock fails', () => {
    writeHolder({ pid: 200, host: 'host-a', heartbeatAt: 1 })
    jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw code('EIO')
    })

    expect(() => lock().acquire()).toThrow('EIO')
    expect(readdirSync(join(dir, 'homebridge-pagerduty'))).toEqual(['instance.lock'])
  })
})

describe('InstanceLock: holding the lock', () => {
  it('reads on every check but rewrites the heartbeat only when a refresh is due', () => {
    let now = NOW
    const subject = lock({ now: () => now })
    expect(subject.heartbeat()).toBeUndefined()
    subject.acquire()

    now += LOCK_REFRESH_MS - 1
    expect(subject.heartbeat()).toBeUndefined()
    expect(holder()).toEqual({ pid: 100, host: 'host-a', heartbeatAt: NOW })

    now += 1
    expect(subject.heartbeat()).toBeUndefined()
    expect(holder()).toEqual({ pid: 100, host: 'host-a', heartbeatAt: NOW + LOCK_REFRESH_MS })
  })

  it('puts back a lock file that was deleted or damaged while it held it', () => {
    const subject = lock()
    subject.acquire()

    rmSync(path)
    subject.heartbeat()
    expect(holder()).toEqual({ pid: 100, host: 'host-a', heartbeatAt: NOW })

    writeHolder('garbage')
    subject.heartbeat()
    expect(holder()).toEqual({ pid: 100, host: 'host-a', heartbeatAt: NOW })
  })

  it('reports another owner, stops holding, and leaves that owner\'s file alone', () => {
    const subject = lock()
    subject.acquire()
    writeHolder({ pid: 200, host: 'host-a', heartbeatAt: NOW })

    expect(subject.heartbeat()).toEqual({ pid: 200, host: 'host-a', heartbeatAt: NOW })
    expect(subject.isHeld).toBe(false)
    expect(subject.heartbeat()).toBeUndefined()
    subject.release()
    expect(holder()).toEqual({ pid: 200, host: 'host-a', heartbeatAt: NOW })
  })

  it('leaves another owner\'s file alone on release, and releases only once', () => {
    const subject = lock()
    subject.acquire()
    writeHolder({ pid: 200, host: 'host-a', heartbeatAt: 1 })

    subject.release()
    subject.release()

    expect(holder()).toEqual({ pid: 200, host: 'host-a', heartbeatAt: 1 })
  })

  it('never throws on release, even when the file cannot be read', () => {
    const subject = lock()
    subject.acquire()
    rmSync(path)
    mkdirSync(path)

    expect(() => subject.release()).not.toThrow()
  })
})

describe('InstanceLock: file system errors', () => {
  it('reports a directory it cannot create', () => {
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
