/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The state file records what PagerDuty has accepted. Losing it is survivable
 * (the resolve sweep), but reading it wrong is not: a record dropped silently
 * leaves an incident open with nothing left that knows about it.
 */

import fs from 'node:fs'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { emptyState, type PersistedState } from '../../../src/state/model'
import { fingerprintRoutingKey, parseState, StateStore } from '../../../src/state/store'
import { StateUnreadableError } from '../../../src/utils/errors'
import { fakeLogger } from '../../helpers/hap'
import { FAKE_ROUTING_KEY } from '../../helpers/secrets'

let dir: string
let path: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pd-store-'))
  path = join(dir, 'state.json')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function populated(): PersistedState {
  const state = emptyState()
  state.routingKeyFingerprint = 'fp'
  state.levels['leak:critical'] = { on: true, changedAt: 1 }
  state.alerts.leak = { resolveAt: null }
  state.rowsSeen['homebridge-example/door'] = { active: true, severity: 'warning', summary: 'Door open', changedAt: 2 }
  state.switches['homebridge-example/door'] = { on: false, changedAt: 3 }
  state.delivered['alert:leak'] = { dedupKey: 'homebridge/leak', severity: 'critical', openedAt: 3 }
  state.delivered['alert:swept'] = { dedupKey: 'homebridge/swept', severity: 'info', openedAt: 3, swept: true }
  state.rejected['alert:other'] = { desiredHash: 'h', at: 4, reason: 'HTTP 400' }
  return state
}

describe('StateStore', () => {
  it('starts empty on first run', () => {
    const store = new StateStore({ path, log: fakeLogger(), persistDelivery: true })

    expect(store.load()).toEqual({ state: emptyState(), outcome: 'fresh' })
  })

  it('round-trips a state through the file, owner-only', async () => {
    const store = new StateStore({ path, log: fakeLogger(), persistDelivery: true })
    await store.save(populated())

    expect(new StateStore({ path, log: fakeLogger(), persistDelivery: true }).load())
      .toEqual({ state: populated(), outcome: 'loaded' })
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600)
    }
  })

  it('moves a corrupt file aside and starts empty', () => {
    writeFileSync(path, '{"version":1,')
    const log = fakeLogger()

    const loaded = new StateStore({ path, log, persistDelivery: true, now: () => 77 }).load()

    expect(loaded.outcome).toBe('corrupt')
    expect(loaded.state).toEqual(emptyState())
    expect(existsSync(`${path}.corrupt-77`)).toBe(true)
    expect(log.lines('warn')[0]).toContain('moved aside')
  })

  it('keeps only the newest few corrupt files it moved aside, because each holds alert names', () => {
    for (const stamp of [100, 200, 300, 400]) {
      writeFileSync(`${path}.corrupt-${stamp}`, '{}')
    }
    writeFileSync(path, '{ torn')

    new StateStore({ path, log: fakeLogger(), persistDelivery: true, now: () => 500 }).load()

    expect(readdirSync(dir).filter((name) => name.includes('.corrupt-')).sort()).toEqual([
      'state.json.corrupt-300',
      'state.json.corrupt-400',
      'state.json.corrupt-500',
    ])
  })

  it('still starts empty when a corrupt file cannot be moved aside', () => {
    writeFileSync(path, 'not json')
    chmodSync(dir, 0o500)
    const log = fakeLogger()

    try {
      const loaded = new StateStore({ path, log, persistDelivery: true }).load()
      expect(loaded.outcome).toBe('corrupt')
      expect(log.lines('warn')[0]).toContain('could not be moved aside')
    } finally {
      chmodSync(dir, 0o700)
    }
  })

  it('throws on a file it cannot read, rather than starting empty', () => {
    // A directory where the file should be reads as EISDIR on every platform.
    const store = new StateStore({ path: dir, log: fakeLogger(), persistDelivery: true })

    expect(() => store.load()).toThrow(StateUnreadableError)
  })

  it('tightens its directory when it finds it open to other users', () => {
    if (process.platform === 'win32') {
      return
    }
    const folder = join(dir, 'homebridge-pagerduty')
    mkdirSync(folder, { mode: 0o755 })
    chmodSync(folder, 0o755)
    const log = fakeLogger()

    new StateStore({ path: join(folder, 'state.json'), log, persistDelivery: true }).load()

    expect(statSync(folder).mode & 0o777).toBe(0o700)
    expect(log.lines('info')).toContain(`tightened ${folder} to owner-only`)
  })

  it('logs a directory mode it cannot change at debug, and still loads', () => {
    if (process.platform === 'win32') {
      return
    }
    const folder = join(dir, 'homebridge-pagerduty')
    mkdirSync(folder, { mode: 0o755 })
    chmodSync(folder, 0o755)
    const log = fakeLogger()
    jest.spyOn(fs, 'chmodSync').mockImplementation(() => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
    })

    expect(new StateStore({ path: join(folder, 'state.json'), log, persistDelivery: true }).load().outcome).toBe('fresh')
    expect(log.lines('debug')).toContain(`could not tighten ${folder}: operation not permitted (EPERM)`)
  })

  it('creates its directory owner-only on first run', () => {
    const nested = join(dir, 'homebridge-pagerduty', 'state.json')

    expect(new StateStore({ path: nested, log: fakeLogger(), persistDelivery: true }).load().outcome).toBe('fresh')
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'homebridge-pagerduty')).mode & 0o777).toBe(0o700)
    }
  })

  it('throws when its directory cannot be created', () => {
    writeFileSync(join(dir, 'homebridge-pagerduty'), 'in the way')
    const store = new StateStore({ path: join(dir, 'homebridge-pagerduty', 'state.json'), log: fakeLogger(), persistDelivery: true })

    expect(() => store.load()).toThrow('state directory could not be created')
  })

  it('in a dry run, writes switch state but keeps the delivery records and key fingerprint it loaded', async () => {
    const real = new StateStore({ path, log: fakeLogger(), persistDelivery: true })
    await real.save(populated())

    const dry = new StateStore({ path, log: fakeLogger(), persistDelivery: false })
    const { state } = dry.load()
    state.levels['leak:critical'] = { on: false, changedAt: 9 }
    state.routingKeyFingerprint = 'new-key'
    state.delivered = {}
    state.rejected = {}
    dry.retainDelivered({
      'alert:swept': { dedupKey: 'homebridge/swept', severity: 'info', openedAt: 8 },
    })
    await dry.save(state)

    const written = JSON.parse(readFileSync(path, 'utf8')) as PersistedState
    expect(written.levels['leak:critical']).toEqual({ on: false, changedAt: 9 })
    expect(written.routingKeyFingerprint).toBe('fp')
    expect(written.delivered).toEqual({
      ...populated().delivered,
      'alert:swept': { dedupKey: 'homebridge/swept', severity: 'info', openedAt: 8 },
    })
    expect(written.rejected).toEqual(populated().rejected)
  })

  it('serializes writes, merges the ones that wait, and always ends on the last snapshot', async () => {
    const order: number[] = []
    let finishFirst: () => void = () => undefined
    const store = new StateStore({
      path,
      log: fakeLogger(),
      persistDelivery: true,
      write: async (_path, value) => {
        order.push((value as PersistedState).levels.x?.changedAt ?? -1)
        if (order.length === 1) {
          await new Promise<void>((resolve) => {
            finishFirst = resolve
          })
        }
      },
    })
    const state = emptyState()
    state.levels.x = { on: true, changedAt: 1 }
    void store.save(state)
    await Promise.resolve()
    for (const changedAt of [2, 3, 4]) {
      state.levels.x = { on: true, changedAt }
      void store.save(state)
    }
    finishFirst()
    await store.flush()

    expect(order).toEqual([1, 4])
  })

  it('writes a save that arrives after a merged write has started', async () => {
    const order: number[] = []
    const store = new StateStore({
      path,
      log: fakeLogger(),
      persistDelivery: true,
      write: async (_path, value) => {
        order.push((value as PersistedState).levels.x?.changedAt ?? -1)
      },
    })
    const state = emptyState()
    for (const changedAt of [1, 2]) {
      state.levels.x = { on: true, changedAt }
      await store.save(state)
    }

    expect(order).toEqual([1, 2])
  })

  it('logs a failed write, says it is unwritable, and keeps going', async () => {
    const log = fakeLogger()
    const store = new StateStore({ path, log, persistDelivery: true, write: () => Promise.reject(new Error('disk full')) })

    await store.save(emptyState())

    expect(log.lines('error')).toEqual([
      'state file could not be written (disk full); paging continues, but check that the Homebridge storage directory is writable and not full',
    ])
    expect(store.writable).toBe(false)
    expect(readdirSync(dir)).toEqual([])
    await store.close()
  })

  it('logs a failing state file at most hourly, retries on its own, and says when it is written again', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
    try {
      const log = fakeLogger()
      let failing = true
      const written: unknown[] = []
      const store = new StateStore({
        path,
        log,
        persistDelivery: true,
        write: (_path, value) => (failing ? Promise.reject(new Error('read-only file system')) : Promise.resolve(void written.push(value))),
      })

      await store.save(emptyState())
      await store.save(emptyState())
      expect(log.lines('error')).toHaveLength(1)

      // Two failures so far, so the retry waits twice the first delay.
      failing = false
      jest.advanceTimersByTime(30_000)
      await store.flush()
      expect(written).toHaveLength(0)
      jest.advanceTimersByTime(30_000)
      await store.flush()

      expect(written).toHaveLength(1)
      expect(store.writable).toBe(true)
      expect(log.lines('info')).toEqual(['state file written again'])
      await store.close()
    } finally {
      jest.useRealTimers()
    }
  })

  describe('after a failed write', () => {
    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('backs off its retries, doubling the wait', async () => {
      let attempts = 0
      const store = new StateStore({ path, log: fakeLogger(), persistDelivery: true, write: () => {
        attempts += 1
        return Promise.reject(new Error('read-only file system'))
      } })

      await store.save(emptyState())
      jest.advanceTimersByTime(30_000)
      await store.flush()
      jest.advanceTimersByTime(30_000)
      await store.flush()
      expect(attempts).toBe(2)

      jest.advanceTimersByTime(30_000)
      await store.flush()
      expect(attempts).toBe(3)
      await store.close()
    })

    it('does not retry once a newer write has succeeded', async () => {
      const outcomes = [false, true]
      let attempts = 0
      let release = (): void => {}
      const store = new StateStore({ path, log: fakeLogger(), persistDelivery: true, write: () => {
        attempts += 1
        const ok = outcomes.shift() ?? true
        return new Promise<void>((resolve, reject) => {
          release = () => (ok ? resolve() : reject(new Error('busy')))
        })
      } })

      void store.save(emptyState())
      await Promise.resolve()
      void store.save(emptyState())
      release()
      await new Promise((resolve) => setImmediate(resolve))
      release()
      await store.flush()
      jest.advanceTimersByTime(5 * 60_000)
      await store.flush()

      expect(attempts).toBe(2)
      expect(store.writable).toBe(true)
      await store.close()
    })

    it('never writes again once closed, even when the last write fails during close', async () => {
      let attempts = 0
      let release = (): void => {}
      const store = new StateStore({ path, log: fakeLogger(), persistDelivery: true, write: () => {
        attempts += 1
        return new Promise<void>((_resolve, reject) => {
          release = () => reject(new Error('busy'))
        })
      } })

      void store.save(emptyState())
      await Promise.resolve()
      const closing = store.close()
      release()
      await closing
      void store.save(emptyState())
      jest.advanceTimersByTime(5 * 60_000)
      await store.flush()

      expect(attempts).toBe(1)
    })
  })

  describe('saveSoon', () => {
    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('writes once, with the latest state, after a short wait', async () => {
      const written: PersistedState[] = []
      const store = new StateStore({ path, log: fakeLogger(), persistDelivery: true, write: (_path, value) => {
        written.push(value as PersistedState)
        return Promise.resolve()
      } })
      const state = emptyState()

      store.saveSoon(state)
      state.routingKeyFingerprint = 'later'
      store.saveSoon(state)
      expect(written).toHaveLength(0)

      jest.advanceTimersByTime(10_000)
      await store.flush()
      expect(written.map((entry) => entry.routingKeyFingerprint)).toEqual(['later'])
    })

    it('is replaced by an immediate save, and written by close', async () => {
      let writes = 0
      const store = new StateStore({ path, log: fakeLogger(), persistDelivery: true, write: () => {
        writes += 1
        return Promise.resolve()
      } })

      store.saveSoon(emptyState())
      await store.save(emptyState())
      jest.advanceTimersByTime(10_000)
      await store.flush()
      expect(writes).toBe(1)

      store.saveSoon(emptyState())
      await store.close()
      expect(writes).toBe(2)
    })

    it('drops a pending write when closed by an instance giving the file up', async () => {
      let writes = 0
      const store = new StateStore({ path, log: fakeLogger(), persistDelivery: true, write: () => {
        writes += 1
        return Promise.resolve()
      } })

      store.saveSoon(emptyState())
      await store.close({ dropPending: true })
      jest.advanceTimersByTime(10_000)
      await store.flush()

      expect(writes).toBe(0)
    })
  })

  it('names a state file written by a newer version when it moves it aside', () => {
    writeFileSync(path, JSON.stringify({ ...populated(), version: 7 }))
    const log = fakeLogger()

    expect(new StateStore({ path, log, persistDelivery: true }).load().outcome).toBe('corrupt')
    expect(log.lines('warn')[0]).toMatch(/^state file was written by a newer version of this plugin \(state version 7\); moved aside and starting empty: /)
  })
})

describe('parseState', () => {
  const valid = JSON.stringify(populated())

  it('accepts a well-formed state', () => {
    expect(parseState(valid)).toEqual(populated())
  })

  it.each<[string, (state: Record<string, unknown>) => void]>([
    ['another version', (state) => { state.version = 2 }],
    ['a non-string fingerprint', (state) => { state.routingKeyFingerprint = 5 }],
    ['a bad maintenance block', (state) => { state.maintenance = { on: 'yes', since: null, until: null } }],
    ['a bad level', (state) => { state.levels = { x: { on: true } } }],
    ['a bad timer', (state) => { state.alerts = { x: { resolveAt: 'soon' } } }],
    ['a bad row', (state) => { state.rowsSeen = { x: { active: true, severity: 'urgent', summary: 's', changedAt: 1 } } }],
    ['a bad signal switch', (state) => { state.switches = { x: { on: 'yes', changedAt: 1 } } }],
    ['a bad delivered record', (state) => { state.delivered = { x: { dedupKey: 1, severity: 'info', openedAt: 1 } } }],
    ['a non-string delivered summary', (state) => {
      state.delivered = { x: { dedupKey: 'k', severity: 'info', openedAt: 1, summary: 5 } }
    }],
    ['a delivered record marked swept with something other than true', (state) => {
      state.delivered = { x: { dedupKey: 'k', severity: 'info', openedAt: 1, swept: 'yes' } }
    }],
    ['a row marked unwritten with something other than true', (state) => {
      state.rowsSeen = { x: { active: true, severity: 'info', summary: 's', changedAt: 1, unwritten: 'yes' } }
    }],
    ['a bad rejected record', (state) => { state.rejected = { x: { desiredHash: 'h', at: 1 } } }],
    ['an array where a record belongs', (state) => { state.levels = [] }],
  ])('rejects the whole file for %s', (_name, damage) => {
    const state = JSON.parse(valid) as Record<string, unknown>
    damage(state)

    expect(parseState(JSON.stringify(state))).toBeUndefined()
  })

  it('reads a file written before signal switches existed', () => {
    const state = JSON.parse(valid) as Record<string, unknown>
    delete state.switches

    expect(parseState(JSON.stringify(state))).toEqual({ ...populated(), switches: {} })
  })

  it('reads the fields that say nothing about an alert, and drops one alone when it is damaged', () => {
    const ownDeadlines = { bootId: 'boot-1', clockOffset: 5, alerts: ['leak'], maintenance: true }
    const extra = { signalStore: { ino: 7, bornAt: null, since: 9 }, faultCauses: ['stalled', 'store'], ownDeadlines }
    expect(parseState(JSON.stringify({ ...populated(), ...extra }))).toEqual({ ...populated(), ...extra })

    // None says what is open in PagerDuty, so none is worth the resolve sweep.
    for (const damage of [
      { signalStore: 5 }, { signalStore: { ino: 'x', bornAt: 1 } }, { signalStore: { ino: 7, bornAt: 1, since: 'x' } },
      { faultCauses: 'stalled' }, { faultCauses: ['unknown'] },
      { ownDeadlines: null }, { ownDeadlines: { ...ownDeadlines, bootId: 1 } }, { ownDeadlines: { ...ownDeadlines, clockOffset: 'x' } },
      { ownDeadlines: { ...ownDeadlines, alerts: [7] } }, { ownDeadlines: { ...ownDeadlines, maintenance: 'yes' } },
    ]) {
      expect(parseState(JSON.stringify({ ...populated(), ...damage }))).toEqual(populated())
    }
  })

  it('reads how long a lost row has been waited for and whether a switch was set since the last read, and rejects either when damaged', () => {
    const door = 'homebridge-example/door'
    const state = populated()
    state.rowsSeen[door] = { ...state.rowsSeen[door], unwritten: true, waitedMs: 60_000 }
    state.switches[door] = { on: false, changedAt: 3, unread: true }
    expect(parseState(JSON.stringify(state))).toEqual(state)

    expect(parseState(JSON.stringify({ ...state, rowsSeen: { [door]: { ...state.rowsSeen[door], waitedMs: 'long' } } }))).toBeUndefined()
    expect(parseState(JSON.stringify({ ...state, switches: { [door]: { ...state.switches[door], unread: 'yes' } } }))).toBeUndefined()
  })

  it('rejects something that is not JSON or not an object', () => {
    expect(parseState('nope')).toBeUndefined()
    expect(parseState('[]')).toBeUndefined()
  })
})

describe('fingerprintRoutingKey', () => {
  it('is a SHA-256 hex digest that does not contain the key', () => {
    const fingerprint = fingerprintRoutingKey(FAKE_ROUTING_KEY)

    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(fingerprint).not.toContain(FAKE_ROUTING_KEY)
  })
})
