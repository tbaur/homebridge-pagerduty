/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The controller end to end: switch writes in, events out, against a stand-in
 * Events API, a real state file and Jest's clock. Each test is one behavior a
 * user would describe ("I turned it off during the outage and nobody was
 * paged"), not one function.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AlertController, type ControllerOptions, type SignalReaderLike } from '../../src/controller'
import type { HttpResponse } from '../../src/delivery/http'
import type { PollResult } from '../../src/signals/reader'
import { emptyState, type PersistedState } from '../../src/state/model'
import { StateStore } from '../../src/state/store'
import type { CatalogEntry, ResolvedConfig, Severity, SignalRow } from '../../src/types'
import { ConnectionError } from '../../src/utils/errors'
import { alert, allowedPlugin, leveledAlert, resolvedConfig, signal } from '../helpers/config'
import { fakeLogger, type RecordingLogger } from '../helpers/hap'
import { OTHER_ROUTING_KEY } from '../helpers/secrets'
import { ManualSleeps } from '../helpers/sleeps'
import { accepted, FakeEventsApi, status } from '../helpers/transport'

const MINUTE = 60_000
const STATE_FILE = 'state.json'

let dir: string
let running: AlertController[]

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'], now: new Date('2026-01-01T00:00:00Z') })
  dir = mkdtempSync(join(tmpdir(), 'pd-controller-'))
  running = []
})

afterEach(async () => {
  for (const controller of running) {
    await controller.stop()
  }
  jest.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

/** Let every promise chain and pending file write run. */
async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

interface Harness {
  controller: AlertController
  api: FakeEventsApi
  log: RecordingLogger
  sleeps: ManualSleeps
  store: StateStore
}

function start(config: ResolvedConfig = resolvedConfig(), overrides: Partial<ControllerOptions> & { api?: FakeEventsApi } = {}): Harness {
  const api = overrides.api ?? new FakeEventsApi()
  const log = fakeLogger()
  const sleeps = new ManualSleeps()
  const store = new StateStore({ path: join(dir, STATE_FILE), log, persistDelivery: !config.options.dryRun })
  const controller = new AlertController({
    config,
    log,
    storageDir: dir,
    pluginVersion: '1.0.0',
    post: api.post,
    random: () => 0.5,
    sleep: sleeps.sleep,
    store,
    // A test that restarts on the same boot of the host says so.
    readBootId: () => undefined,
    ...overrides,
  })
  controller.start()
  running.push(controller)
  return { controller, api, log, sleeps, store }
}

async function restart(previous: Harness, config: ResolvedConfig, api = previous.api): Promise<Harness> {
  await previous.controller.stop()
  running = running.filter((entry) => entry !== previous.controller)
  return start(config, { api })
}

/** The state file once every queued write has landed. */
async function stateOnDisk(h: Harness): Promise<PersistedState> {
  await h.store.flush()
  return JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')) as PersistedState
}

describe('switches', () => {
  it('pages on, resolves off, and records what PagerDuty accepted', async () => {
    const h = start()

    h.controller.setLevel('leak', 'critical', true)
    await flush()
    expect(h.api.actions).toEqual(['trigger homebridge/leak critical'])
    expect(h.api.urls).toEqual(['https://events.pagerduty.com/v2/enqueue'])
    expect(h.controller.isLevelOn('leak', 'critical')).toBe(true)
    expect((await stateOnDisk(h)).delivered['alert:leak']).toEqual(expect.objectContaining({ dedupKey: 'homebridge/leak', severity: 'critical' }))

    h.controller.setLevel('leak', 'critical', false)
    await flush()
    expect(h.api.actions).toEqual(['trigger homebridge/leak critical', 'resolve homebridge/leak'])
    expect((await stateOnDisk(h)).delivered).toEqual({})
    expect(h.log.lines('info')).toEqual(expect.arrayContaining(['Zone One Leak: switched on', 'Zone One Leak: switched off']))
  })

  it('raises severity but never lowers it, and resolves when the last level goes off', async () => {
    const h = start(resolvedConfig({ alerts: [leveledAlert('freezer', ['warning', 'critical'])] }))

    h.controller.setLevel('freezer', 'warning', true)
    await flush()
    h.controller.setLevel('freezer', 'critical', true)
    await flush()
    h.controller.setLevel('freezer', 'critical', false)
    await flush()
    h.controller.setLevel('freezer', 'warning', false)
    await flush()

    expect(h.api.actions).toEqual([
      'trigger homebridge/freezer warning',
      'trigger homebridge/freezer critical',
      'resolve homebridge/freezer',
    ])
  })

  it('holds the triggers of an alert that flaps, sends its current state later, and never holds a resolve', async () => {
    const h = start()
    for (let index = 0; index < 5; index += 1) {
      h.controller.setLevel('leak', 'critical', true)
      await flush()
      h.controller.setLevel('leak', 'critical', false)
      await flush()
      jest.advanceTimersByTime(MINUTE)
    }

    h.controller.setLevel('leak', 'critical', true)
    await flush()
    expect(h.api.actions.filter((action) => action.startsWith('trigger'))).toHaveLength(5)
    expect(h.log.lines('warn')).toEqual([
      'Zone One Leak: 5 triggers in 10 min; holding new triggers for up to 5 min, then sending the current state. Resolves still go out',
    ])
    expect(h.controller.gauges().damped).toBe(1)

    jest.advanceTimersByTime(3 * MINUTE)
    expect(h.controller.isDeliveryFault()).toBe(false)

    jest.advanceTimersByTime(2 * MINUTE)
    await flush()
    expect(h.api.actions.filter((action) => action.startsWith('trigger'))).toHaveLength(6)
    expect(h.api.actions.filter((action) => action.startsWith('resolve'))).toHaveLength(5)
    expect(h.controller.gauges().damped).toBe(0)

    jest.advanceTimersByTime(20 * MINUTE)
    h.controller.setLevel('leak', 'critical', false)
    await flush()
    h.controller.setLevel('leak', 'critical', true)
    await flush()
    expect(h.api.actions.slice(-2)).toEqual(['resolve homebridge/leak', 'trigger homebridge/leak critical'])
    expect(h.log.lines('warn')).toHaveLength(1)
  })

  it('sends a damped alert\'s raise and its resolve at once', async () => {
    const h = start(resolvedConfig({ alerts: [leveledAlert('freezer', ['warning', 'critical'])] }))
    for (let index = 0; index < 5; index += 1) {
      h.controller.setLevel('freezer', 'warning', true)
      await flush()
      if (index < 4) {
        h.controller.setLevel('freezer', 'warning', false)
        await flush()
      }
    }

    h.controller.setLevel('freezer', 'critical', true)
    await flush()
    expect(h.api.actions.at(-1)).toBe('trigger homebridge/freezer critical')
    expect(h.controller.gauges().damped).toBe(0)

    h.controller.setLevel('freezer', 'critical', false)
    h.controller.setLevel('freezer', 'warning', false)
    await flush()
    expect(h.api.actions.at(-1)).toBe('resolve homebridge/freezer')
  })

  it('does not count a page whose answer was lost as flapping, so its retry is never held', async () => {
    const api = new FakeEventsApi()
    const h = start(resolvedConfig(), { api })
    for (let index = 0; index < 4; index += 1) {
      h.controller.setLevel('leak', 'critical', true)
      await flush()
      h.controller.setLevel('leak', 'critical', false)
      await flush()
    }
    api.queue(status(502), status(502))
    h.controller.setLevel('leak', 'critical', true)
    await flush()
    h.sleeps.releaseNext()
    await flush()
    h.sleeps.releaseNext()
    await flush()

    expect(h.api.actions.slice(-3)).toEqual(Array.from({ length: 3 }, () => 'trigger homebridge/leak critical'))
    expect(h.controller.gauges()).toEqual(expect.objectContaining({ damped: 0, pending: 0, openAlerts: 1 }))
  })

  it('warns once per spell of damping, however often the alert flaps within it', async () => {
    const h = start()
    for (let index = 0; index < 9; index += 1) {
      h.controller.setLevel('leak', 'critical', true)
      await flush()
      h.controller.setLevel('leak', 'critical', false)
      await flush()
    }

    expect(h.api.actions.filter((action) => action.startsWith('trigger'))).toHaveLength(5)
    expect(h.log.lines('warn')).toHaveLength(1)
  })

  it('does not hold a damped alert longer because the clock was corrected back', async () => {
    const h = start()
    for (let index = 0; index < 5; index += 1) {
      h.controller.setLevel('leak', 'critical', true)
      await flush()
      h.controller.setLevel('leak', 'critical', false)
      await flush()
    }
    jest.setSystemTime(Date.now() - 180 * MINUTE)
    h.controller.setLevel('leak', 'critical', true)
    await flush()
    expect(h.api.actions.at(-1)).toBe('resolve homebridge/leak')

    jest.advanceTimersByTime(10 * MINUTE)
    await flush()

    expect(h.api.actions.at(-1)).toBe('trigger homebridge/leak critical')
  })

  it('ignores writes for unknown alerts and repeated writes that change nothing', async () => {
    const h = start()

    h.controller.setLevel('nope', 'critical', true)
    h.controller.setLevel('leak', 'critical', false)
    await flush()

    expect(h.api.bodies).toEqual([])
  })

  it('sends to the EU endpoint for an EU account', async () => {
    const h = start(resolvedConfig({ region: 'eu' }))

    h.controller.setLevel('leak', 'critical', true)
    await flush()

    expect(h.api.urls).toEqual(['https://events.eu.pagerduty.com/v2/enqueue'])
  })

  it('turns an alert off when its resolve timer runs out', async () => {
    const h = start(resolvedConfig({ alerts: [alert({ resolveAfterMinutes: 1 })] }))
    h.controller.setLevel('leak', 'critical', true)
    await flush()

    jest.advanceTimersByTime(MINUTE)
    await flush()

    expect(h.controller.isLevelOn('leak', 'critical')).toBe(false)
    expect(h.api.actions).toEqual(['trigger homebridge/leak critical', 'resolve homebridge/leak'])
    expect(h.log.lines('info')).toContain('Zone One Leak: resolve timer expired; switched off')
  })

  it('cancels an armed resolve timer when resolveAfterMinutes is set to 0', async () => {
    const h = start(resolvedConfig({ alerts: [alert({ resolveAfterMinutes: 1 })] }))
    h.controller.setLevel('leak', 'critical', true)
    await flush()

    const next = await restart(h, resolvedConfig())
    await flush()
    jest.advanceTimersByTime(MINUTE)
    await flush()

    expect(next.controller.isLevelOn('leak', 'critical')).toBe(true)
    expect(next.api.actions).toEqual(['trigger homebridge/leak critical'])
    expect(next.log.lines('info')).toContain('Zone One Leak: resolve timer cancelled; resolveAfterMinutes is 0')
    expect((await stateOnDisk(next)).alerts.leak?.resolveAt).toBeNull()
  })

  it('sends the new summary while the alert stays open', async () => {
    const h = start()
    h.controller.setLevel('leak', 'critical', true)
    await flush()

    const next = await restart(h, resolvedConfig({ alerts: [alert({ summary: 'Water is still there' })] }))
    await flush()

    expect(next.api.actions).toEqual(['trigger homebridge/leak critical', 'trigger homebridge/leak critical'])
    const body = next.api.bodies[1]
    expect(body?.event_action).toBe('trigger')
    if (body?.event_action === 'trigger') {
      expect(body.payload.summary).toBe('Water is still there')
    }
  })

  it('tells listeners about changes, and survives one that throws', async () => {
    const h = start()
    const seen: number[] = []
    h.controller.onChange(() => {
      throw new Error('listener broke')
    })
    h.controller.onChange(() => seen.push(1))

    h.controller.setLevel('leak', 'critical', true)
    await flush()

    expect(seen.length).toBeGreaterThan(0)
    expect(h.log.lines('debug')).toContain('change listener failed: listener broke')
  })

  it('refuses to be used before start', () => {
    const controller = new AlertController({ config: resolvedConfig(), log: fakeLogger(), storageDir: dir, pluginVersion: '1' })

    expect(() => controller.isLevelOn('leak', 'critical')).toThrow('controller used before start()')
  })

  it('stops sending after stop', async () => {
    const h = start()
    await h.controller.stop()

    h.controller.setLevel('leak', 'critical', true)
    h.controller.setMaintenance(true)
    await flush()

    expect(h.api.bodies).toEqual([])
  })
})

describe('maintenance', () => {
  it('holds a page until maintenance ends, then sends it', async () => {
    const h = start()
    h.controller.setMaintenance(true)
    h.controller.setLevel('leak', 'critical', true)
    await flush()
    expect(h.api.bodies).toEqual([])
    expect(h.controller.gauges().heldByMaintenance).toBe(1)
    expect(h.controller.isDeliveryFault()).toBe(false)

    h.controller.setMaintenance(false)
    await flush()

    expect(h.api.actions).toEqual(['trigger homebridge/leak critical'])
    expect(h.log.lines('info')).toEqual(expect.arrayContaining([
      'maintenance on: new pages are held for up to 240 min; resolves still go out',
      'maintenance off: sending anything still active',
    ]))
  })

  it('never holds a resolve, and lets a bypassing alert through', async () => {
    const config = resolvedConfig({ alerts: [alert(), alert({ id: 'smoke', bypassMaintenance: true })] })
    const h = start(config)
    h.controller.setLevel('leak', 'critical', true)
    await flush()

    h.controller.setMaintenance(true)
    h.controller.setLevel('leak', 'critical', false)
    h.controller.setLevel('smoke', 'critical', true)
    await flush()

    expect(h.api.actions).toEqual(['trigger homebridge/leak critical', 'resolve homebridge/leak', 'trigger homebridge/smoke critical'])
  })

  it('turns itself off after maxMinutes and sends what was held', async () => {
    const h = start(resolvedConfig({ maintenance: { switch: true, name: 'PagerDuty Maintenance', maxMinutes: 15 } }))
    h.controller.setMaintenance(true)
    h.controller.setMaintenance(true)
    h.controller.setLevel('leak', 'critical', true)

    jest.advanceTimersByTime(15 * MINUTE)
    await flush()

    expect(h.controller.isMaintenanceOn()).toBe(false)
    expect(h.api.actions).toEqual(['trigger homebridge/leak critical'])
    expect(h.log.lines('warn')).toContain('maintenance turned itself off after 15 min; paging is back on')
  })

  it('gives a maintenance window with no end time one, so it cannot hold pages forever', async () => {
    const state = emptyState()
    state.maintenance = { on: true, since: Date.now(), until: null }
    writeFileSync(join(dir, STATE_FILE), JSON.stringify(state))
    const h = start(resolvedConfig({ maintenance: { switch: true, name: 'PagerDuty Maintenance', maxMinutes: 15 } }))
    h.controller.setLevel('leak', 'critical', true)
    await flush()
    expect(h.api.actions).toEqual([])
    expect(h.log.lines('warn')).toContain('maintenance had no end time; it now turns itself off in 15 min')

    jest.advanceTimersByTime(15 * MINUTE)
    await flush()

    expect(h.controller.isMaintenanceOn()).toBe(false)
    expect(h.api.actions).toEqual(['trigger homebridge/leak critical'])
  })

  it('is left on when its setting cannot be read, and still turns itself off', async () => {
    const first = start(resolvedConfig({ maintenance: { switch: true, name: 'PagerDuty Maintenance', maxMinutes: 15 } }))
    first.controller.setMaintenance(true)

    const config = resolvedConfig({ maintenance: { switch: false, name: 'PagerDuty Maintenance', maxMinutes: 15 }, heldMaintenance: true })
    const second = await restart(first, config)
    second.controller.setLevel('leak', 'critical', true)
    await flush()
    expect(second.controller.isMaintenanceOn()).toBe(true)
    expect(second.api.actions).toEqual([])

    jest.advanceTimersByTime(15 * MINUTE)
    await flush()
    expect(second.controller.isMaintenanceOn()).toBe(false)
    expect(second.api.actions).toEqual(['trigger homebridge/leak critical'])
  })

  // A board with no clock chip starts near the time it lost power, and is
  // corrected once the network is up.
  describe.each<[string, Partial<ResolvedConfig>, () => boolean]>([
    ['maintenance', { maintenance: { switch: true, name: 'PagerDuty Maintenance', maxMinutes: 60 } }, () => running.at(-1)?.isMaintenanceOn() === true],
    ['a resolve timer', { alerts: [alert({ resolveAfterMinutes: 60 })] }, () => running.at(-1)?.isLevelOn('leak', 'critical') === true],
  ])('and a corrected clock: %s', (_name, overrides, isStillOn) => {
    const boot = (id: string | undefined): Partial<ControllerOptions> => ({ readBootId: () => id })

    function startOn(options: Partial<ControllerOptions> = {}): Harness {
      const h = start(resolvedConfig(overrides), options)
      h.controller.setMaintenance(true)
      h.controller.setLevel('leak', 'critical', true)
      return h
    }

    it.each([['forward', 180], ['back', -180]])('lasts its full time when it was set before the clock went %s', async (_direction, minutes) => {
      startOn()
      jest.advanceTimersByTime(5_000)

      jest.setSystemTime(Date.now() + minutes * MINUTE)
      jest.advanceTimersByTime(59 * MINUTE)
      await flush()
      expect(isStillOn()).toBe(true)

      jest.advanceTimersByTime(MINUTE)
      await flush()
      expect(isStillOn()).toBe(false)
    })

    it('lasts its full time across a restart right after the correction', async () => {
      const first = startOn()
      jest.advanceTimersByTime(5_000)
      jest.setSystemTime(Date.now() + 180 * MINUTE)

      await restart(first, resolvedConfig(overrides))
      jest.advanceTimersByTime(59 * MINUTE)
      expect(isStillOn()).toBe(true)

      jest.advanceTimersByTime(MINUTE)
      await flush()
      expect(isStillOn()).toBe(false)
    })

    it.each([['after', false], ['during', true]])('lasts its full time when the clock is corrected %s a restart', async (_when, isDuring) => {
      const correct = (): unknown => jest.setSystemTime(Date.now() + 180 * MINUTE)
      await startOn(boot('boot-1')).controller.stop()
      running = []
      if (isDuring) {
        correct()
      }
      start(resolvedConfig(overrides), boot('boot-1'))
      jest.advanceTimersByTime(5_000)
      if (!isDuring) {
        correct()
      }

      jest.advanceTimersByTime(59 * MINUTE)
      await flush()
      expect(isStillOn()).toBe(true)

      jest.advanceTimersByTime(MINUTE)
      await flush()
      expect(isStillOn()).toBe(false)
    })

    it('ends when its time passed while Homebridge was stopped, on the same boot with the clock right', async () => {
      await startOn(boot('boot-1')).controller.stop()
      running = []
      jest.advanceTimersByTime(61 * MINUTE)

      start(resolvedConfig(overrides), boot('boot-1'))

      expect(isStillOn()).toBe(false)
    })

    it.each([['says which boot it is', 'boot-1', 'boot-2'], ['does not', undefined, undefined]])(
      'ends within a minute of the correction when it was set before a reboot and its time has passed, on a host that %s', async (_name, before, after) => {
      await startOn(boot(before)).controller.stop()
      running = []
      // Twice: the second run on this boot must not take it for one of its own.
      await start(resolvedConfig(overrides), boot(after)).controller.stop()
      running = []
      start(resolvedConfig(overrides), boot(after))
      jest.advanceTimersByTime(5_000)
      expect(isStillOn()).toBe(true)

      jest.setSystemTime(Date.now() + 180 * MINUTE)
      jest.advanceTimersByTime(MINUTE)
      await flush()

      expect(isStillOn()).toBe(false)
    },
    )
  })

  it('does not move a timer that was set after the clock was corrected', async () => {
    const config = resolvedConfig({ alerts: [alert({ resolveAfterMinutes: 60 }), alert({ id: 'smoke', resolveAfterMinutes: 60 })] })
    const h = start(config)
    h.controller.setLevel('leak', 'critical', true)
    jest.advanceTimersByTime(5_000)
    jest.setSystemTime(Date.now() + 180 * MINUTE)
    h.controller.setLevel('smoke', 'critical', true)

    jest.advanceTimersByTime(59 * MINUTE)
    expect(h.controller.isLevelOn('leak', 'critical')).toBe(true)
    expect(h.controller.isLevelOn('smoke', 'critical')).toBe(true)

    jest.advanceTimersByTime(MINUTE)
    await flush()
    expect(h.controller.isLevelOn('leak', 'critical')).toBe(false)
    expect(h.controller.isLevelOn('smoke', 'critical')).toBe(false)
  })

  it('is ignored when the switch is not configured, and ended at start if it was left on', async () => {
    const first = start()
    first.controller.setMaintenance(true)

    const second = await restart(first, resolvedConfig({ maintenance: { switch: false, name: 'PagerDuty Maintenance', maxMinutes: 240 } }))
    second.controller.setMaintenance(true)

    expect(second.controller.isMaintenanceOn()).toBe(false)
    expect(second.log.lines('info')).toContain('maintenance ended: maintenance.switch is off in config')
  })
})

describe('outages', () => {
  it('retries, opens the delivery sensor after two minutes, and recovers', async () => {
    const api = new FakeEventsApi().queue(status(503))
    const h = start(resolvedConfig(), { api })
    h.controller.setLevel('leak', 'critical', true)
    await flush()
    expect(h.controller.gauges().outage).toBe(true)

    jest.advanceTimersByTime(2 * MINUTE)
    expect(h.controller.isDeliveryFault()).toBe(true)
    expect(h.log.lines('warn')).toContain('pages are not going out; delivery sensor open')

    h.sleeps.releaseNext()
    await flush()
    expect(h.api.actions).toEqual(['trigger homebridge/leak critical', 'trigger homebridge/leak critical'])
    expect(h.controller.isDeliveryFault()).toBe(false)
    expect(h.log.lines('info')).toContain('PagerDuty recovered after 2 min')
    expect(h.log.lines('info')).toContain('pages are going out again; delivery sensor closed')
  })

  it('logs when pages stop going out even with the delivery sensor turned off', async () => {
    const config = resolvedConfig()
    const api = new FakeEventsApi().queue(status(503))
    const h = start({ ...config, options: { ...config.options, deliveryFaultSensor: false } }, { api })
    h.controller.setLevel('leak', 'critical', true)
    await flush()

    jest.advanceTimersByTime(2 * MINUTE)
    h.sleeps.releaseNext()
    await flush()

    expect(h.log.lines('warn')).toContain('pages are not going out')
    expect(h.log.lines('info')).toContain('pages are going out again')
  })

  it('restarts a sender that stopped unexpectedly, from the health check', async () => {
    const log = fakeLogger()
    const info = log.info.bind(log)
    let thrown = false
    log.info = (message: string): void => {
      if (!thrown && message.endsWith('trigger sent (critical)')) {
        thrown = true
        throw new Error('logger failed')
      }
      info(message)
    }
    const h = start(resolvedConfig({ alerts: [alert(), alert({ id: 'smoke' })] }), { log })
    h.controller.setLevel('leak', 'critical', true)
    h.controller.setLevel('smoke', 'critical', true)
    await flush()
    expect(h.api.actions).toEqual(['trigger homebridge/leak critical'])
    expect(log.lines('error')[0]).toMatch(/^sender stopped unexpectedly \(logger failed\); it starts again on its own/)

    jest.advanceTimersByTime(5_000)
    await flush()

    expect(h.api.actions).toEqual(['trigger homebridge/leak critical', 'trigger homebridge/smoke critical'])
  })

  it('sends nothing for an alert that opened and closed while unreachable, and says so', async () => {
    // Only a request that never left proves that nothing is open. A 503 does not.
    const api = new FakeEventsApi().queue(new ConnectionError('connect timed out after 5000ms', { notSent: true }))
    const h = start(resolvedConfig({ alerts: [alert(), alert({ id: 'smoke' })] }), { api })
    h.controller.setLevel('leak', 'critical', true)
    await flush()
    h.controller.setLevel('leak', 'critical', false)
    h.sleeps.releaseNext()
    await flush()
    expect(h.api.actions).toEqual(['trigger homebridge/leak critical'])

    h.controller.setLevel('smoke', 'critical', true)
    await flush()

    expect(h.api.actions).toEqual(['trigger homebridge/leak critical', 'trigger homebridge/smoke critical'])
    expect(h.log.lines('info')).toContain('PagerDuty recovered after 1 min; 1 alert(s) opened and closed while unreachable, not sent')
  })

  it.each<[string, HttpResponse | Error]>([
    ['the answer was lost', new ConnectionError('request timed out after 30000ms')],
    ['the server failed after it may have taken the event', status(504)],
  ])('resolves an alert that turned off before the retry when %s', async (_name, answer) => {
    const api = new FakeEventsApi().queue(answer)
    const h = start(resolvedConfig(), { api })
    h.controller.setLevel('leak', 'critical', true)
    await flush()
    expect(h.controller.gauges().openAlerts).toBe(0)

    h.controller.setLevel('leak', 'critical', false)
    h.sleeps.releaseNext()
    await flush()

    expect(h.api.actions).toEqual(['trigger homebridge/leak critical', 'resolve homebridge/leak'])
    expect((await stateOnDisk(h)).delivered).toEqual({})
    // PagerDuty may have paged for it, so the log must not say it was not sent.
    expect(h.log.lines('info')).toContain('PagerDuty recovered after 1 min')
  })

  it('sends the page again under the same key when its answer was lost, so it stays one incident', async () => {
    const api = new FakeEventsApi().queue(new ConnectionError('request timed out after 30000ms'))
    const h = start(resolvedConfig(), { api })
    h.controller.setLevel('leak', 'critical', true)
    await flush()
    h.sleeps.releaseNext()
    await flush()

    expect(h.api.actions).toEqual(['trigger homebridge/leak critical', 'trigger homebridge/leak critical'])
    expect(h.controller.gauges().openAlerts).toBe(1)
    const record = (await stateOnDisk(h)).delivered['alert:leak']
    expect(record).toEqual(expect.objectContaining({ severity: 'critical', summary: 'Water detected in Zone One' }))
    expect(record?.swept).toBeUndefined()
  })

  it.each([[429], [403]])('owes no resolve after a %i, because PagerDuty took nothing', async (code) => {
    const api = new FakeEventsApi().queue(status(code))
    const h = start(resolvedConfig(), { api })
    h.controller.setLevel('leak', 'critical', true)
    await flush()
    h.controller.setLevel('leak', 'critical', false)
    h.sleeps.releaseNext()
    await flush()

    expect(h.api.actions).toEqual(['trigger homebridge/leak critical'])
    expect((await stateOnDisk(h)).delivered).toEqual({})
  })

  it('still owes the resolve when a later attempt never left, because an earlier one may have been taken', async () => {
    const api = new FakeEventsApi().queue(status(502), new ConnectionError('connect timed out after 5000ms', { notSent: true }))
    const h = start(resolvedConfig(), { api })
    h.controller.setLevel('leak', 'critical', true)
    await flush()
    h.sleeps.releaseNext()
    await flush()
    h.controller.setLevel('leak', 'critical', false)
    h.sleeps.releaseNext()
    await flush()

    expect(h.api.actions).toEqual(['trigger homebridge/leak critical', 'trigger homebridge/leak critical', 'resolve homebridge/leak'])
  })

  it('holds the retry during maintenance but still sends the resolve', async () => {
    const api = new FakeEventsApi().queue(new ConnectionError('request timed out after 30000ms'))
    const h = start(resolvedConfig(), { api })
    h.controller.setLevel('leak', 'critical', true)
    await flush()
    h.controller.setMaintenance(true)
    h.sleeps.releaseNext()
    await flush()
    expect(h.api.actions).toEqual(['trigger homebridge/leak critical'])
    expect(h.controller.gauges().heldByMaintenance).toBe(1)

    h.controller.setLevel('leak', 'critical', false)
    await flush()

    expect(h.api.actions).toEqual(['trigger homebridge/leak critical', 'resolve homebridge/leak'])
  })

  it('keeps the accepted severity when the answer to a raise is lost', async () => {
    const api = new FakeEventsApi().queue(accepted(), new ConnectionError('request timed out after 30000ms'))
    const h = start(resolvedConfig({ alerts: [leveledAlert('freezer', ['warning', 'critical'])] }), { api })
    h.controller.setLevel('freezer', 'warning', true)
    await flush()
    h.controller.setLevel('freezer', 'critical', true)
    await flush()

    expect((await stateOnDisk(h)).delivered['alert:freezer']).toEqual(expect.objectContaining({ severity: 'warning', summary: 'Freezer temperature is high' }))
    h.sleeps.releaseNext()
    await flush()
    expect(h.api.actions.slice(1)).toEqual(['trigger homebridge/freezer critical', 'trigger homebridge/freezer critical'])
  })

  it('aborts a request in flight on stop', async () => {
    let seenSignal: AbortSignal | undefined
    const h = start(resolvedConfig(), {
      post: (_url, _body, options) => {
        seenSignal = options.signal
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      },
    })
    h.controller.setLevel('leak', 'critical', true)
    await flush()

    await h.controller.stop()

    expect(seenSignal?.aborted).toBe(true)
  })
})

describe('rejections', () => {
  it('records a 4xx, opens the sensor, does not retry, and forgets it once the alert closes', async () => {
    const api = new FakeEventsApi().queue(status(400, '{"message":"Event object is invalid"}'))
    const h = start(resolvedConfig(), { api })

    h.controller.setLevel('leak', 'critical', true)
    await flush()
    expect(h.controller.isDeliveryFault()).toBe(true)
    expect(h.controller.gauges().rejected).toBe(1)
    expect(h.log.lines('warn')).toContain(
      'Zone One Leak: PagerDuty rejected the trigger: HTTP 400: Event object is invalid. Not retried until the alert changes',
    )
    expect(h.log.lines('warn')).toContain('PagerDuty rejected a page; delivery sensor open. Other pages still send')

    jest.advanceTimersByTime(10 * MINUTE)
    await flush()
    expect(h.api.bodies).toHaveLength(1)

    h.controller.setLevel('leak', 'critical', false)
    await flush()
    expect(h.controller.isDeliveryFault()).toBe(false)
    expect((await stateOnDisk(h)).rejected).toEqual({})
    // PagerDuty said no, so nothing is open and nothing is owed.
    expect(h.api.bodies).toHaveLength(1)
    expect((await stateOnDisk(h)).delivered).toEqual({})
  })

  it('still resolves a rejected alert when an earlier attempt may have opened it', async () => {
    const api = new FakeEventsApi().queue(status(502), status(400))
    const h = start(resolvedConfig(), { api })
    h.controller.setLevel('leak', 'critical', true)
    await flush()
    h.sleeps.releaseNext()
    await flush()
    expect(h.controller.gauges().rejected).toBe(1)

    h.controller.setLevel('leak', 'critical', false)
    await flush()

    expect(h.api.actions).toEqual(['trigger homebridge/leak critical', 'trigger homebridge/leak critical', 'resolve homebridge/leak'])
    expect(h.controller.isDeliveryFault()).toBe(false)
  })
})

describe('restarts', () => {
  it('does not page twice for something already delivered', async () => {
    const first = start()
    first.controller.setLevel('leak', 'critical', true)
    await flush()

    const second = await restart(first, resolvedConfig())
    await flush()

    expect(second.api.actions).toEqual(['trigger homebridge/leak critical'])
    expect(second.controller.isLevelOn('leak', 'critical')).toBe(true)
  })

  describe('after a crash while a page was in flight', () => {
    /** Start, turn the switch on, and leave the disk as it was while the request was unanswered. */
    async function crashInFlight(config: ResolvedConfig): Promise<PersistedState> {
      const api = new FakeEventsApi().queue(() => new Promise(() => undefined))
      const h = start(config, { api })
      h.controller.setLevel('leak', 'critical', true)
      await flush()
      const saved = await stateOnDisk(h)
      // Stop would wait for an answer that never comes, so end only its timers.
      running = running.filter((entry) => entry !== h.controller)
      void h.controller.stop()
      await flush()
      writeFileSync(join(dir, STATE_FILE), JSON.stringify(saved))
      return saved
    }

    it('pages again under the same key while the switch is still on', async () => {
      const saved = await crashInFlight(resolvedConfig())
      // A release that does not know `swept` reads this as a delivery. The
      // lowest severity and an empty summary make it send the page anyway.
      expect(saved.delivered['alert:leak']).toEqual({
        dedupKey: 'homebridge/leak', severity: 'info', openedAt: Date.now(), summary: '', swept: true,
      })

      const next = start()
      await flush()

      expect(next.api.actions).toEqual(['trigger homebridge/leak critical'])
      expect(next.controller.gauges().openAlerts).toBe(1)
    })

    it('resolves when the resolve timer ran out while it was down', async () => {
      const config = resolvedConfig({ alerts: [alert({ resolveAfterMinutes: 5 })] })
      await crashInFlight(config)
      jest.setSystemTime(Date.now() + 10 * MINUTE)

      const next = start(config)
      await flush()

      expect(next.api.actions).toEqual(['resolve homebridge/leak'])
    })
  })

  it.each([['forward', 180], ['back', -180]])('opens the delivery sensor after the time that really passed when the clock is corrected %s', async (_direction, minutes) => {
    const h = start(resolvedConfig(), { api: new FakeEventsApi().queue(new ConnectionError('connect ECONNREFUSED')) })
    h.controller.setLevel('leak', 'critical', true)
    await flush()
    jest.advanceTimersByTime(MINUTE)

    jest.setSystemTime(Date.now() + minutes * MINUTE)
    jest.advanceTimersByTime(MINUTE - 5_000)
    expect(h.controller.isDeliveryFault()).toBe(false)

    jest.advanceTimersByTime(10_000)
    expect(h.controller.isDeliveryFault()).toBe(true)
  })

  it('keeps the delivery sensor open across a restart in an outage, until a page gets through', async () => {
    const api = new FakeEventsApi().queue(status(503), status(503))
    const first = start(resolvedConfig(), { api })
    first.controller.setLevel('leak', 'critical', true)
    await flush()
    jest.advanceTimersByTime(2 * MINUTE)
    expect(first.controller.isDeliveryFault()).toBe(true)

    const second = await restart(first, resolvedConfig())
    expect(second.controller.isDeliveryFault()).toBe(true)
    await flush()
    expect(second.controller.isDeliveryFault()).toBe(true)

    second.sleeps.releaseNext()
    await flush()
    expect(second.controller.isDeliveryFault()).toBe(false)
    expect((await stateOnDisk(second)).faultCauses).toBeUndefined()
  })

  it('starts with the delivery sensor closed when what was stuck is no longer due', async () => {
    const api = new FakeEventsApi().queue(new ConnectionError('connect timed out after 5000ms', { notSent: true }))
    const config = resolvedConfig({ alerts: [alert({ resolveAfterMinutes: 5 })] })
    const first = start(config, { api })
    first.controller.setLevel('leak', 'critical', true)
    await flush()
    jest.advanceTimersByTime(2 * MINUTE)
    expect(first.controller.isDeliveryFault()).toBe(true)
    await first.controller.stop()
    running = running.filter((entry) => entry !== first.controller)
    const saved = JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')) as PersistedState
    writeFileSync(join(dir, STATE_FILE), JSON.stringify({ ...saved, delivered: {} }))
    jest.setSystemTime(Date.now() + 10 * MINUTE)

    const second = start(config, { api })
    await flush()

    expect(second.controller.isDeliveryFault()).toBe(false)
    expect(second.api.actions).toEqual(['trigger homebridge/leak critical'])
  })

  it('resolves an alert that was removed from config, and forgets its switch', async () => {
    const config = resolvedConfig({ alerts: [alert(), alert({ id: 'smoke' })] })
    const first = start(config)
    first.controller.setLevel('smoke', 'critical', true)
    await flush()

    const second = await restart(first, resolvedConfig())
    await flush()

    expect(second.api.actions).toEqual(['trigger homebridge/smoke critical', 'resolve homebridge/smoke'])
    expect(Object.keys((await stateOnDisk(second)).levels)).toEqual([])
  })

  it('does not page when a level that was on is removed and later added back', async () => {
    const both = resolvedConfig({ alerts: [leveledAlert('freezer', ['warning', 'critical'])] })
    const first = start(both)
    first.controller.setLevel('freezer', 'warning', true)
    await flush()

    const second = await restart(first, resolvedConfig({ alerts: [leveledAlert('freezer', ['critical'])] }))
    await flush()
    const third = await restart(second, both)
    await flush()

    expect(third.api.actions).toEqual(['trigger homebridge/freezer warning', 'resolve homebridge/freezer'])
    expect(third.controller.isLevelOn('freezer', 'warning')).toBe(false)
  })

  it('keeps an alert that is missing from config while an entry cannot be identified', async () => {
    const both = resolvedConfig({ alerts: [alert({ resolveAfterMinutes: 60 }), alert({ id: 'smoke' })] })
    const first = start(both)
    first.controller.setLevel('leak', 'critical', true)
    await flush()

    const second = await restart(first, resolvedConfig({ alerts: [alert({ id: 'smoke' })], holdsUnlistedAlerts: true }))
    await flush()
    expect(second.api.actions).toEqual(['trigger homebridge/leak critical'])

    const third = await restart(second, both)
    await flush()

    expect(third.api.actions).toEqual(['trigger homebridge/leak critical'])
    expect(third.controller.isLevelOn('leak', 'critical')).toBe(true)
    expect((await stateOnDisk(third)).alerts.leak?.resolveAt).not.toBeNull()
  })

  it('leaves a held alert exactly as it was', async () => {
    const first = start()
    first.controller.setLevel('leak', 'critical', true)
    await flush()

    const second = await restart(first, resolvedConfig({ alerts: [], heldAlertIds: ['leak'] }))
    await flush()

    expect(second.api.actions).toEqual(['trigger homebridge/leak critical'])
    expect(second.controller.isLevelOn('leak', 'critical')).toBe(true)
  })

  it('resolves every closed alert after a corrupt state file', async () => {
    writeFileSync(join(dir, STATE_FILE), '{ torn')
    const h = start()
    await flush()

    expect(h.api.actions).toEqual(['resolve homebridge/leak'])
    expect(h.log.lines('warn')).toContain('sending resolve for 1 alert(s) the lost state file may have left open')
  })

  it('pages an info alert that turns on before a corrupt-file resolve goes out', async () => {
    writeFileSync(join(dir, STATE_FILE), '{ torn')
    const api = new FakeEventsApi().queue(new Error('network down'))
    const h = start(resolvedConfig({ alerts: [alert({ levels: [{ severity: 'info', name: 'Zone One Leak Info' }] })] }), { api })
    await flush()
    expect((await stateOnDisk(h)).delivered['alert:leak']).toEqual(expect.objectContaining({ swept: true }))
    expect(h.controller.gauges().openAlerts).toBe(0)

    h.controller.setLevel('leak', 'info', true)
    h.sleeps.releaseNext()
    await flush()

    expect(h.api.actions).toEqual(['resolve homebridge/leak', 'trigger homebridge/leak info'])
    const record = (await stateOnDisk(h)).delivered['alert:leak']
    expect(record).toEqual(expect.objectContaining({ severity: 'info', summary: 'Water detected in Zone One' }))
    expect(record?.swept).toBeUndefined()
    expect(h.controller.gauges().openAlerts).toBe(1)
  })

  it('warns about a changed key, then sends what is active on the new one', async () => {
    const first = start()
    first.controller.setLevel('leak', 'critical', true)
    await flush()

    const second = await restart(first, resolvedConfig({ routingKey: OTHER_ROUTING_KEY }))
    await flush()

    expect(second.api.actions).toEqual(['trigger homebridge/leak critical', 'trigger homebridge/leak critical'])
    expect(second.api.bodies[1].routing_key).toBe(OTHER_ROUTING_KEY)
    expect(second.log.lines('warn')[0]).toContain('the integration key changed while 1 alert(s) were open: Zone One Leak.')
  })

  it('names an alert that may be open on the old key, because the answer to its page was lost', async () => {
    const config = resolvedConfig({ alerts: [alert(), alert({ id: 'smoke', name: 'Zone Two Smoke' })] })
    const api = new FakeEventsApi().queue(accepted(), new ConnectionError('request timed out after 30000ms'))
    const first = start(config, { api })
    first.controller.setLevel('leak', 'critical', true)
    await flush()
    first.controller.setLevel('smoke', 'critical', true)
    await flush()
    first.controller.setLevel('smoke', 'critical', false)

    const second = await restart(first, { ...config, routingKey: OTHER_ROUTING_KEY })

    expect(second.log.lines('warn')).toEqual([
      'the integration key changed while 1 alert(s) were open: Zone One Leak; 1 alert(s) may be open: Zone Two Smoke. '
      + 'PagerDuty ignores a resolve sent on a different key, so resolve these in PagerDuty by hand. '
      + 'Anything still active is being sent on the new key',
    ])
  })

  it('keeps its files in the plugin directory, and throws when the state file there cannot be read', () => {
    const controller = new AlertController({ config: resolvedConfig(), log: fakeLogger(), storageDir: dir, pluginVersion: '1' })
    mkdirSync(join(dir, 'homebridge-pagerduty', STATE_FILE), { recursive: true })

    expect(() => controller.start()).toThrow('state file could not be read')
  })
})

describe('dry run', () => {
  it('logs what it would send, sends nothing, and keeps delivery out of the state file', async () => {
    const h = start(resolvedConfig({ options: { ...resolvedConfig().options, dryRun: true } }))

    h.controller.setLevel('leak', 'critical', true)
    await flush()
    h.controller.setLevel('leak', 'critical', false)
    await flush()
    await h.controller.stop()

    expect(h.api.bodies).toEqual([])
    expect(h.log.lines('info')).toEqual(expect.arrayContaining([
      'dry run: would send trigger (critical) for Zone One Leak as homebridge/leak',
      'dry run: would send resolve for Zone One Leak as homebridge/leak',
    ]))
    expect((await stateOnDisk(h)).delivered).toEqual({})
  })

  it('leaves a key change for the next real start', async () => {
    const first = start()
    first.controller.setLevel('leak', 'critical', true)
    await flush()
    const before = await stateOnDisk(first)

    const dry = await restart(first, resolvedConfig({
      routingKey: OTHER_ROUTING_KEY,
      options: { ...resolvedConfig().options, dryRun: true },
    }))
    await flush()

    const saved = await stateOnDisk(dry)
    expect(dry.api.bodies).toHaveLength(1)
    expect(dry.log.lines('info')).toEqual(expect.arrayContaining([
      'dry run: would send trigger (critical) for Zone One Leak as homebridge/leak',
    ]))
    expect(saved.routingKeyFingerprint).toBe(before.routingKeyFingerprint)
    expect(saved.delivered['alert:leak']?.dedupKey).toBe('homebridge/leak')

    const real = await restart(dry, resolvedConfig({ routingKey: OTHER_ROUTING_KEY }))
    await flush()

    expect(real.api.actions).toEqual(['trigger homebridge/leak critical', 'trigger homebridge/leak critical'])
    expect(real.api.bodies[1].routing_key).toBe(OTHER_ROUTING_KEY)
    expect(real.log.lines('warn')[0]).toContain('the integration key changed while 1 alert(s) were open')
  })

  it('keeps a corrupt-file resolve sweep for the next real start', async () => {
    writeFileSync(join(dir, STATE_FILE), '{ torn')
    const base = resolvedConfig()
    const dry = start(resolvedConfig({ options: { ...base.options, dryRun: true } }))
    await flush()

    expect(dry.api.bodies).toEqual([])
    expect(dry.log.lines('info')).toEqual(expect.arrayContaining([
      'dry run: would send resolve for Zone One Leak as homebridge/leak',
    ]))
    expect((await stateOnDisk(dry)).delivered['alert:leak']?.dedupKey).toBe('homebridge/leak')

    const real = await restart(dry, resolvedConfig())
    await flush()

    expect(real.api.actions).toEqual(['resolve homebridge/leak'])
  })
})

describe('the signal store', () => {
  const PLUGINS = [allowedPlugin('homebridge-example')]
  const STORE_PATH = (): string => join(dir, 'homebridge-pagerduty', 'signals-2026-10-24', 'signals.sqlite')

  function row(overrides: Partial<SignalRow> = {}): SignalRow {
    return { plugin: 'homebridge-example', signal: 'door', active: true, severity: 'warning', summary: 'Door open', updatedAt: 1, ...overrides }
  }

  function entry(plugin: string, name: string, summary = 'Door open', severity: Severity = 'warning'): CatalogEntry {
    return { plugin, signal: name, summary, severity }
  }

  function rows(list: SignalRow[], extra: Partial<Extract<PollResult, { kind: 'rows' }>> = {}): PollResult {
    const catalog = list.map((item) => entry(item.plugin, item.signal, item.summary, item.severity))
    return { kind: 'rows', rows: list, complete: true, catalog, invalidRows: 0, ...extra }
  }

  /** A reader that answers each poll from a script, then repeats the last answer as `unchanged`. */
  function scriptedReader(script: PollResult[], calls: string[] = []): ControllerOptions['createReader'] {
    return (path, allowed) => {
      calls.push(`open ${path} ${allowed.join(',')}`)
      const reader: SignalReaderLike = {
        create: () => {
          calls.push('create')
        },
        poll: () => script.shift() ?? { kind: 'unchanged' },
        close: () => undefined,
      }
      return reader
    }
  }

  it('pages for a row from an allowed plugin and resolves when it clears', async () => {
    const calls: string[] = []
    const h = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), {
      createReader: scriptedReader([rows([row()]), rows([row({ active: false })])], calls),
    })
    await flush()
    expect(h.api.actions).toEqual(['trigger homebridge/homebridge-example/door warning'])
    expect(calls).toEqual([`open ${STORE_PATH()} homebridge-example`, 'create'])

    jest.advanceTimersByTime(2_000)
    await flush()

    expect(h.api.actions).toEqual(['trigger homebridge/homebridge-example/door warning', 'resolve homebridge/homebridge-example/door'])
    expect(h.controller.gauges().storeOk).toBe(true)
  })

  it('pages with the title and severity set in config, and the plugin text as detail', async () => {
    const settings = signal({ signal: 'door', summary: 'Zone Two door open', severity: 'critical' })
    const h = start(resolvedConfig({ alerts: [], signalPlugins: [allowedPlugin('homebridge-example', [settings])] }), {
      createReader: scriptedReader([rows([row()])]),
    })
    await flush()

    expect(h.api.actions).toEqual(['trigger homebridge/homebridge-example/door critical'])
    const body = h.api.bodies[0]
    expect(body.event_action === 'trigger' && body.payload).toEqual(expect.objectContaining({
      summary: 'Zone Two door open',
      custom_details: { origin: 'signal', detail: 'Door open' },
    }))
  })

  it('drives a signal switch from the row, and pages or resolves when a person flips it', async () => {
    const settings = signal({ signal: 'door', switch: true, switchName: 'Zone Two' })
    const h = start(resolvedConfig({ alerts: [], signalPlugins: [allowedPlugin('homebridge-example', [settings])] }), {
      createReader: scriptedReader([rows([row()])]),
    })
    await flush()
    const ref = { plugin: 'homebridge-example', signal: 'door' }
    expect(h.controller.isSignalSwitchOn(ref)).toBe(true)

    h.controller.setSignalSwitch(ref, false)
    await flush()
    h.controller.setSignalSwitch(ref, true)
    await flush()

    expect(h.api.actions).toEqual([
      'trigger homebridge/homebridge-example/door warning',
      'resolve homebridge/homebridge-example/door',
      'trigger homebridge/homebridge-example/door warning',
    ])
    expect(h.log.lines('info')).toEqual(expect.arrayContaining(['Zone Two: switched off', 'Zone Two: switched on']))
    expect((await stateOnDisk(h)).switches['homebridge-example/door']).toEqual(expect.objectContaining({ on: true }))
  })

  it('ignores a switch write for a signal without a switch', async () => {
    const h = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), { createReader: scriptedReader([rows([])]) })

    h.controller.setSignalSwitch({ plugin: 'homebridge-example', signal: 'door' }, true)
    await flush()

    expect(h.api.bodies).toEqual([])
  })

  it('leaves a plugin\'s open alert alone when its settings cannot be read', async () => {
    const first = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), { createReader: scriptedReader([rows([row()])]) })
    await flush()

    const config = resolvedConfig({ alerts: [], heldSignals: { all: false, plugins: ['homebridge-example'], switches: { plugins: [], signals: [] } } })
    await first.controller.stop()
    running = running.filter((entry) => entry !== first.controller)
    const second = start(config, { api: first.api, createReader: scriptedReader([rows([], { catalog: [entry('homebridge-example', 'door')] })]) })
    await flush()

    expect(second.api.actions).toEqual(['trigger homebridge/homebridge-example/door warning'])
    expect(Object.keys((await stateOnDisk(second)).rowsSeen)).toEqual(['homebridge-example/door'])
    expect(second.log.lines('info').filter((line) => line.includes('allow it under Plugin Signals'))).toEqual([])
  })

  it('keeps paging a signal whose switch setting cannot be read, and keeps its switch following the row', async () => {
    const switched = [allowedPlugin('homebridge-example', [signal({ signal: 'door', switch: true, switchName: 'Zone Two' })])]
    const first = start(resolvedConfig({ alerts: [], signalPlugins: switched }), { createReader: scriptedReader([rows([row({ active: false })])]) })
    await flush()

    const config = resolvedConfig({
      alerts: [],
      signalPlugins: PLUGINS,
      heldSignals: { all: false, plugins: [], switches: { plugins: [], signals: ['homebridge-example/door'] } },
    })
    await first.controller.stop()
    running = running.filter((entry) => entry !== first.controller)
    const second = start(config, { api: first.api, createReader: scriptedReader([rows([row({ active: false })]), rows([row({ active: true, updatedAt: Date.now() })])]) })
    jest.advanceTimersByTime(2_000)
    await flush()

    expect(second.api.actions).toEqual(['trigger homebridge/homebridge-example/door warning'])
    expect((await stateOnDisk(second)).switches['homebridge-example/door']?.on).toBe(true)
  })

  it('resolves what a plugin had open once it is no longer allowed', async () => {
    const first = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), { createReader: scriptedReader([rows([row()])]) })
    await flush()

    const config = resolvedConfig({ alerts: [], signalPlugins: [{ plugin: 'homebridge-example', allow: false, signals: [] }] })
    await first.controller.stop()
    running = running.filter((entry) => entry !== first.controller)
    const second = start(config, { api: first.api, createReader: scriptedReader([rows([row()])]) })
    await flush()

    expect(second.api.actions).toEqual(['trigger homebridge/homebridge-example/door warning', 'resolve homebridge/homebridge-example/door'])
    expect((await stateOnDisk(second)).rowsSeen).toEqual({})
  })

  it('names each plugin that is not allowed once, logs invalid rows quietly, and an over-full store loudly', async () => {
    const other = entry('homebridge-other', 'x')
    const h = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), {
      createReader: scriptedReader([
        rows([], { catalog: [other], invalidRows: 2, complete: false }),
        rows([], { catalog: [other, entry('homebridge-other', 'y')] }),
      ]),
    })
    jest.advanceTimersByTime(2_000)
    await flush()

    expect(h.log.lines('info').filter((line) => line.includes('homebridge-other'))).toEqual([
      'signal store: homebridge-other writes signals; allow it under Plugin Signals to page for it',
    ])
    expect(h.log.lines('debug')).toContain('signal store: 2 row(s) failed validation and were ignored')
    expect(h.log.lines('warn')).toContain('signal store holds more rows than are read; rows that have gone are not cleared until it shrinks')
  })

  it('warns about an over-full store at most hourly', async () => {
    const h = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), {
      createReader: scriptedReader([rows([row()], { complete: false }), rows([row({ updatedAt: 2 })], { complete: false })]),
    })
    jest.advanceTimersByTime(2_000)
    await flush()

    const line = 'signal store holds more rows than are read; rows that have gone are not cleared until it shrinks'
    expect(h.log.lines('warn').filter((entry) => entry === line)).toHaveLength(1)
    expect(h.log.lines('debug')).toContain(line)
  })

  it('keeps the last rows while the store is unreadable, opens the sensor after five minutes, and recovers', async () => {
    const unavailable: PollResult = { kind: 'unavailable', reason: 'file is not a database' }
    const script: PollResult[] = [rows([row()]), ...Array.from({ length: 151 }, () => unavailable), { kind: 'unchanged' }]
    const h = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), { createReader: scriptedReader(script) })
    await flush()

    jest.advanceTimersByTime(2_000)
    expect(h.log.lines('warn')).toEqual(['signal store unavailable (file is not a database); keeping the last rows read'])
    expect(h.controller.gauges().storeOk).toBe(false)

    jest.advanceTimersByTime(5 * MINUTE)
    expect(h.controller.isDeliveryFault()).toBe(true)
    expect(h.log.lines('warn')).toEqual([
      'signal store unavailable (file is not a database); keeping the last rows read',
      'pages are not going out; delivery sensor open',
    ])

    jest.advanceTimersByTime(2_000)
    expect(h.controller.isDeliveryFault()).toBe(false)
    expect(h.log.lines('info')).toContain('signal store readable again')
    expect(h.log.lines('info')).toContain('pages are going out again; delivery sensor closed')
    expect(h.api.actions).toEqual(['trigger homebridge/homebridge-example/door warning'])
  })

  it('logs a busy store at debug only', async () => {
    const h = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), {
      createReader: scriptedReader([{ kind: 'unavailable', reason: 'busy' }, rows([])]),
    })
    jest.advanceTimersByTime(2_000)
    await flush()

    expect(h.log.lines('warn')).toEqual([])
    expect(h.log.lines('debug')).toContain('signal store unavailable (busy); keeping the last rows read')
    expect(h.log.lines('info')).not.toContain('signal store readable again')
  })

  it('warns once a busy store has been busy long enough to open the sensor', async () => {
    const busy: PollResult = { kind: 'unavailable', reason: 'busy' }
    const h = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), {
      createReader: scriptedReader([rows([]), ...Array.from({ length: 200 }, () => busy)]),
    })
    await flush()

    jest.advanceTimersByTime(5 * MINUTE - 2_000)
    expect(h.log.lines('warn')).toEqual([])

    jest.advanceTimersByTime(4_000)
    expect(h.log.lines('warn')).toEqual(['signal store unavailable (busy); keeping the last rows read', 'pages are not going out; delivery sensor open'])
    expect(h.controller.isDeliveryFault()).toBe(true)
  })

  it.each([['forward', 180], ['back', -180]])('counts how long the store was unreadable by the time that really passed when the clock is corrected %s', (_direction, minutes) => {
    const busy: PollResult = { kind: 'unavailable', reason: 'busy' }
    const h = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), { createReader: scriptedReader(Array.from({ length: 400 }, () => busy)) })
    jest.advanceTimersByTime(MINUTE)

    jest.setSystemTime(Date.now() + minutes * MINUTE)
    jest.advanceTimersByTime(3 * MINUTE)
    expect(h.controller.isDeliveryFault()).toBe(false)

    jest.advanceTimersByTime(MINUTE + 10_000)
    expect(h.controller.isDeliveryFault()).toBe(true)
  })

  it('names a plugin once when its updated_at is not Unix milliseconds', async () => {
    const seconds = Math.floor(Date.now() / 1_000)
    const h = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), {
      createReader: scriptedReader([
        rows([row({ updatedAt: seconds })]),
        rows([row({ active: false, updatedAt: seconds + 60 })]),
        rows([row({ updatedAt: Date.now() })]),
      ]),
    })
    jest.advanceTimersByTime(4_000)
    await flush()

    expect(h.log.lines('info').filter((line) => line.includes('Unix milliseconds'))).toEqual([
      'signal store: homebridge-example wrote an updated_at that is not a time in Unix milliseconds; using the time it was read',
    ])
  })

  it('lists every plugin\'s signals, and reports a change when a name or its severity changes', () => {
    const script = [
      rows([], { catalog: [entry('homebridge-other', 'x')] }),
      rows([], { catalog: [entry('homebridge-other', 'x', 'New text')] }),
      rows([], { catalog: [entry('homebridge-other', 'x', 'New text', 'error')] }),
      rows([], { catalog: [entry('homebridge-other', 'x', 'New text', 'error'), entry('homebridge-other', 'y')] }),
    ]
    const h = start(resolvedConfig({ alerts: [] }), { createReader: scriptedReader(script) })
    let changes = 0
    h.controller.onCatalogChange(() => {
      changes += 1
    })
    expect(h.controller.signalCatalog()).toEqual([entry('homebridge-other', 'x')])

    jest.advanceTimersByTime(6_000)

    expect(changes).toBe(2)
    expect(h.controller.signalCatalog()).toHaveLength(2)
  })

  it('keeps going when a catalog listener throws', () => {
    const h = start(resolvedConfig({ alerts: [] }), {
      createReader: scriptedReader([{ kind: 'unavailable', reason: 'missing' }, rows([], { catalog: [entry('homebridge-other', 'x')] })]),
    })
    h.controller.onCatalogChange(() => {
      throw new Error('listener failed')
    })

    jest.advanceTimersByTime(2_000)

    expect(h.log.lines('debug')).toContain('catalog listener failed: listener failed')
  })

  it('reads a missing store as empty and an unreadable one as unknown', () => {
    const config = resolvedConfig({ alerts: [], signalPlugins: PLUGINS })
    const missing = start(config, { createReader: scriptedReader([{ kind: 'unavailable', reason: 'missing' }]) })
    expect(missing.controller.signalCatalog()).toEqual([])

    const broken = start(config, { createReader: scriptedReader([{ kind: 'unavailable', reason: 'file is not a database' }]) })
    expect(broken.controller.signalCatalog()).toBeUndefined()
  })

  it('with no plugin allowed, reads the store without creating it, and never counts it as a fault', async () => {
    const calls: string[] = []
    const h = start(resolvedConfig({ alerts: [] }), {
      createReader: scriptedReader([{ kind: 'unavailable', reason: 'missing' }, { kind: 'unavailable', reason: 'file is not a database' }], calls),
    })
    jest.advanceTimersByTime(2_000)
    await flush()

    expect(calls).toEqual([`open ${STORE_PATH()} `])
    expect(h.log.lines('warn')).toEqual([])
    expect(h.log.lines('debug')).toContain('signal store unavailable (file is not a database)')
    expect(h.controller.gauges().storeOk).toBeNull()
  })

  it('treats a store that cannot be created as unavailable', async () => {
    const h = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), {
      createReader: () => ({
        create: () => {
          throw new Error('permission denied')
        },
        poll: () => ({ kind: 'unavailable', reason: 'missing' }),
        close: () => undefined,
      }),
    })
    await flush()

    expect(h.log.lines('warn')[0]).toBe('signal store unavailable (permission denied); keeping the last rows read')
  })

  it('keeps a store fault across a restart, until the store can be read', async () => {
    const unavailable: PollResult = { kind: 'unavailable', reason: 'file is not a database' }
    const config = resolvedConfig({ alerts: [], signalPlugins: PLUGINS })
    const first = start(config, { createReader: scriptedReader(Array.from({ length: 200 }, () => unavailable)) })
    jest.advanceTimersByTime(5 * MINUTE)
    expect(first.controller.isDeliveryFault()).toBe(true)
    await first.controller.stop()
    running = running.filter((entry) => entry !== first.controller)

    const second = start(config, { createReader: scriptedReader([unavailable, rows([])]) })
    expect(second.controller.isDeliveryFault()).toBe(true)
    jest.advanceTimersByTime(2_000)

    expect(second.controller.isDeliveryFault()).toBe(false)
  })

  it('does not take a lost store file as an all-clear, before or after a restart, until the plugin writes again', async () => {
    const config = resolvedConfig({ alerts: [], signalPlugins: PLUGINS })
    const old = { ino: 1, bornAt: 100 }
    const fresh = { ino: 2, bornAt: 200 }
    const first = start(config, { createReader: scriptedReader([rows([row(), row({ signal: 'window' })], { store: old })]) })
    await flush()
    await first.controller.stop()
    running = running.filter((entry) => entry !== first.controller)
    const opened = ['trigger homebridge/homebridge-example/door warning', 'trigger homebridge/homebridge-example/window warning']
    expect(first.api.actions).toEqual(opened)

    const second = start(config, { api: first.api, createReader: scriptedReader([rows([], { store: fresh })]) })
    await flush()
    expect(second.api.actions).toEqual(opened)
    expect(second.log.lines('info')).toContain('signal store: the file is new; 2 active signal(s) stay as they were while waiting for their plugins to write them again')
    // Saved at once: with only the new file on disk, a crash would turn them into a clear.
    expect(Object.values((await stateOnDisk(second)).rowsSeen).map((seen) => seen.unwritten)).toEqual([true, true])
    await second.controller.stop()
    running = running.filter((entry) => entry !== second.controller)

    const third = start(config, {
      api: first.api,
      createReader: scriptedReader([
        rows([], { store: fresh }),
        rows([row(), row({ signal: 'window', active: false })], { store: fresh }),
        rows([row({ signal: 'window', active: false })], { store: fresh }),
      ]),
    })
    await flush()
    expect(third.api.actions).toEqual(opened)

    jest.advanceTimersByTime(2_000)
    await flush()
    expect(third.api.actions).toEqual([...opened, 'resolve homebridge/homebridge-example/window'])

    // Written to this file and then deleted from it, so this time it is a clear.
    jest.advanceTimersByTime(2_000)
    await flush()
    expect(third.api.actions.at(-1)).toBe('resolve homebridge/homebridge-example/door')
  })

  describe('after the store file was lost', () => {
    const HOUR = 60 * MINUTE
    const old = { ino: 1, bornAt: 100 }
    const fresh = { ino: 2, bornAt: 200 }
    const config = resolvedConfig({ alerts: [], signalPlugins: PLUGINS })
    const window = row({ signal: 'window', active: false })
    const doorCleared = 'signal store: homebridge-example has not written 1 active signal(s) again since the file was lost; '
      + 'counting as cleared: homebridge-example/door'
    const opened = 'trigger homebridge/homebridge-example/door warning'
    const resolved = 'resolve homebridge/homebridge-example/door'

    it('resolves a signal an hour after its plugin wrote others to the new file but not that one', async () => {
      const h = start(config, {
        createReader: scriptedReader([rows([row()], { store: old }), rows([], { store: fresh }), rows([window], { store: fresh })]),
      })
      await flush()
      jest.advanceTimersByTime(4_000 + HOUR - 2_000)
      await flush()
      expect(h.api.actions).toEqual([opened])
      expect(h.log.lines('warn')).toEqual([])

      jest.advanceTimersByTime(2_000)
      await flush()
      expect(h.api.actions).toEqual([opened, resolved])
      expect(h.log.lines('warn')).toEqual([doorCleared])
      expect((await stateOnDisk(h)).rowsSeen['homebridge-example/door']).toEqual({
        active: false, severity: 'warning', summary: 'Door open', changedAt: Date.now(),
      })
    })

    it('resolves it after 12 hours when its plugin writes nothing, and pages again when the plugin does', async () => {
      const script = [rows([row()], { store: old }), rows([], { store: fresh })]
      const h = start(config, { createReader: scriptedReader(script) })
      await flush()
      jest.advanceTimersByTime(12 * HOUR)
      await flush()
      expect(h.api.actions).toEqual([opened])

      jest.advanceTimersByTime(2_000)
      await flush()
      expect(h.api.actions).toEqual([opened, resolved])
      expect(h.log.lines('warn')).toEqual([doorCleared])

      script.push(rows([row()], { store: fresh }))
      jest.advanceTimersByTime(2_000)
      await flush()
      expect(h.api.actions).toEqual([opened, resolved, opened])
    })

    it('adds up the 12 hours across restarts, and is not misled by a corrected clock', async () => {
      let api: FakeEventsApi | undefined
      const run = async (script: PollResult[], minutes: number): Promise<Harness> => {
        const h: Harness = start(config, { ...(api === undefined ? {} : { api }), createReader: scriptedReader(script) })
        api = h.api
        jest.advanceTimersByTime(minutes * MINUTE)
        await flush()
        return h
      }
      const stop = async (h: Harness): Promise<void> => {
        await h.controller.stop()
        running = []
      }
      await stop(await run([rows([row()], { store: old }), rows([], { store: fresh })], 5 * 60))
      jest.setSystemTime(Date.now() + 3 * HOUR)
      const second = await run([rows([], { store: fresh })], 5 * 60)
      await stop(second)
      const saved = (await stateOnDisk(second)).rowsSeen['homebridge-example/door'].waitedMs ?? 0
      expect(Math.round(saved / MINUTE)).toBe(10 * 60)

      const third = await run([rows([], { store: fresh })], 2 * 60 - 1)
      expect(third.api.actions).toEqual([opened])
      jest.advanceTimersByTime(2 * MINUTE)
      await flush()
      expect(third.api.actions).toEqual([opened, resolved])
      expect(third.log.lines('warn')).toEqual([doorCleared])
    })

    it('waits an hour at least after a start, because that starts the plugin too', async () => {
      const first = start(config, { createReader: scriptedReader([rows([row()], { store: old }), rows([], { store: fresh })]) })
      jest.advanceTimersByTime(12 * HOUR - MINUTE)
      await flush()
      await first.controller.stop()
      running = []

      const second = start(config, { api: first.api, createReader: scriptedReader([rows([], { store: fresh })]) })
      jest.advanceTimersByTime(HOUR - MINUTE)
      await flush()
      expect(second.api.actions).toEqual([opened])

      jest.advanceTimersByTime(MINUTE)
      await flush()
      expect(second.api.actions).toEqual([opened, resolved])
    })

    it('saves the time waited once an hour, in case the run ends without a stop', async () => {
      const h = start(config, { createReader: scriptedReader([rows([row()], { store: old }), rows([], { store: fresh })]) })
      jest.advanceTimersByTime(2_000)
      await flush()
      const save = jest.spyOn(h.store, 'save')

      jest.advanceTimersByTime(3 * HOUR + MINUTE)

      expect(save).toHaveBeenCalledTimes(3)
      const saved = (await stateOnDisk(h)).rowsSeen['homebridge-example/door'].waitedMs ?? 0
      expect(Math.round(saved / HOUR)).toBe(3)
    })

    it('keeps a signal whose plugin was held when the file was lost, once its setting is fixed', async () => {
      const held = resolvedConfig({ alerts: [], signalPlugins: [], heldSignals: { all: false, plugins: ['homebridge-example'], switches: { plugins: [], signals: [] } } })
      const first = start(config, { createReader: scriptedReader([rows([row()], { store: old })]) })
      await flush()
      await first.controller.stop()
      const second = start(held, { api: first.api, createReader: scriptedReader([rows([], { store: fresh })]) })
      await flush()
      await second.controller.stop()
      running = []

      const third = start(config, { api: first.api, createReader: scriptedReader([rows([], { store: fresh }), rows([row({ active: false })], { store: fresh })]) })
      await flush()
      expect(third.api.actions).toEqual([opened])

      jest.advanceTimersByTime(2_000)
      await flush()
      expect(third.api.actions).toEqual([opened, resolved])
    })

    it('gives a plugin that has written the full hour again after a restart, and is not misled by a corrected clock', async () => {
      const first = start(config, {
        createReader: scriptedReader([rows([row()], { store: old }), rows([window], { store: fresh })]),
      })
      jest.advanceTimersByTime(50 * MINUTE)
      await flush()
      await first.controller.stop()
      running = []

      const second = start(config, { api: first.api, createReader: scriptedReader([rows([window], { store: fresh })]) })
      jest.setSystemTime(Date.now() + 3 * HOUR)
      jest.advanceTimersByTime(50 * MINUTE)
      await flush()
      expect(second.api.actions).toEqual([opened])

      jest.advanceTimersByTime(10 * MINUTE)
      await flush()
      expect(second.api.actions).toEqual([opened, resolved])
    })

    it('turns the signal\'s switch off with it', async () => {
      const settings = signal({ signal: 'door', switch: true, switchName: 'Zone Two' })
      const h = start(resolvedConfig({ alerts: [], signalPlugins: [allowedPlugin('homebridge-example', [settings])] }), {
        createReader: scriptedReader([rows([row()], { store: old }), rows([window], { store: fresh })]),
      })
      const ref = { plugin: 'homebridge-example', signal: 'door' }
      expect(h.controller.isSignalSwitchOn(ref)).toBe(true)

      jest.advanceTimersByTime(HOUR + 2_000)
      await flush()

      expect(h.controller.isSignalSwitchOn(ref)).toBe(false)
      expect(h.api.actions).toEqual([opened, resolved])
    })

    it('resolves a signal whose switch was turned off and on by hand, and pages for its next one', async () => {
      const settings = signal({ signal: 'door', switch: true, switchName: 'Zone Two' })
      const ref = { plugin: 'homebridge-example', signal: 'door' }
      const script = [rows([row()], { store: old })]
      const h = start(resolvedConfig({ alerts: [], signalPlugins: [allowedPlugin('homebridge-example', [settings])] }), { createReader: scriptedReader(script) })
      await flush()
      jest.advanceTimersByTime(2_000)
      h.controller.setSignalSwitch(ref, false)
      await flush()
      h.controller.setSignalSwitch(ref, true)
      await flush()
      script.push(rows([window], { store: fresh }))
      jest.advanceTimersByTime(HOUR + 2_000)
      await flush()
      expect(h.controller.isSignalSwitchOn(ref)).toBe(false)
      expect(h.api.actions).toEqual([opened, resolved, opened, resolved])

      script.push(rows([row({ updatedAt: Date.now() })], { store: fresh }))
      jest.advanceTimersByTime(2_000)
      await flush()
      expect(h.api.actions.at(-1)).toBe(opened)
    })

    describe.each([['with a switch', true], ['without a switch', false]])('and an older copy of it was put back, for a signal %s', (_name, hasSwitch) => {
      const settings = signal({ signal: 'door', switch: hasSwitch, switchName: 'Zone Two' })
      const switched = resolvedConfig({ alerts: [], signalPlugins: [allowedPlugin('homebridge-example', [settings])] })

      /** The door was in one state, then in the other, and then the file with the first state is back. */
      async function putBack(wasActive: boolean): Promise<{ h: Harness; write: (active: boolean) => Promise<void> }> {
        const before = row({ active: wasActive, updatedAt: Date.now() - HOUR })
        const script = [
          rows([before], { store: old }),
          rows([row({ active: !wasActive, updatedAt: Date.now() })], { store: old }),
          rows([before], { store: fresh }),
          // Another signal changes, so the old row is read again.
          rows([before, window], { store: fresh }),
        ]
        const h = start(switched, { createReader: scriptedReader(script) })
        const write = async (active: boolean): Promise<void> => {
          script.push(rows([row({ active, updatedAt: Date.now() })], { store: fresh }))
          jest.advanceTimersByTime(2_000)
          await flush()
        }
        await flush()
        jest.advanceTimersByTime(2_000)
        await flush()
        jest.advanceTimersByTime(4_000)
        await flush()
        return { h, write }
      }

      it('keeps an active signal, and resolves it when its plugin says so', async () => {
        const { h, write } = await putBack(false)
        expect(h.api.actions).toEqual([opened])

        await write(false)
        expect(h.api.actions).toEqual([opened, resolved])
        await write(true)
        expect(h.api.actions).toEqual([opened, resolved, opened])
      })

      it('does not page again for a cleared signal, and pages when its plugin says so', async () => {
        const { h, write } = await putBack(true)
        expect(h.api.actions).toEqual([opened, resolved])

        await write(true)
        expect(h.api.actions).toEqual([opened, resolved, opened])
      })

      it('remembers which copy it is across a restart', async () => {
        const { h } = await putBack(false)
        await h.controller.stop()
        running = []
        const before = row({ active: false, updatedAt: Date.now() - HOUR })

        const second = start(switched, { api: h.api, createReader: scriptedReader([rows([before], { store: fresh })]) })
        await flush()
        expect(second.api.actions).toEqual([opened])

        jest.advanceTimersByTime(HOUR + 2_000)
        await flush()
        expect(second.api.actions).toEqual([opened, resolved])
        expect(second.log.lines('warn')).toEqual([doorCleared])
      })
    })

    it('does not count a row as missing while the new file is only partly read, and starts no wait then', async () => {
      const script = [rows([row()], { store: old }), rows([window], { store: fresh, complete: false })]
      const h = start(config, { createReader: scriptedReader(script) })
      jest.advanceTimersByTime(24 * HOUR)
      await flush()
      expect((await stateOnDisk(h)).rowsSeen['homebridge-example/door'].unwritten).toBeUndefined()
      expect(h.api.actions).toEqual([opened])

      // The first whole read has the row, so when it goes, it is a clear.
      script.push(rows([row(), window], { store: fresh }), rows([window], { store: fresh }))
      jest.advanceTimersByTime(4_000)
      await flush()
      expect(h.api.actions).toEqual([opened, resolved])
    })

    it('waits when the first whole read of the new file lacks the row, because it may never have been there', async () => {
      const script = [rows([row()], { store: old }), rows([], { store: fresh, complete: false }), rows([window], { store: fresh })]
      const h = start(config, { createReader: scriptedReader(script) })
      jest.advanceTimersByTime(4_000)
      await flush()
      expect(h.api.actions).toEqual([opened])

      jest.advanceTimersByTime(HOUR)
      await flush()
      expect(h.api.actions).toEqual([opened, resolved])
    })
  })

  it.each([
    ['pages for a signal that became active', false, 'trigger homebridge/homebridge-example/door warning'],
    ['resolves a signal that cleared', true, 'resolve homebridge/homebridge-example/door'],
  ])('%s after a power cut, although the clock is behind its switch', async (_name, wasActive, sent) => {
    const config = resolvedConfig({ alerts: [], signalPlugins: [allowedPlugin('homebridge-example', [signal({ signal: 'door', switch: true, switchName: 'Zone Two' })])] })
    const at = Date.now()
    const store = { ino: 1, bornAt: 100 }
    const first = start(config, {
      createReader: scriptedReader([rows([row({ active: !wasActive, updatedAt: at - 1 })], { store }), rows([row({ active: wasActive, updatedAt: at })], { store })]),
    })
    jest.advanceTimersByTime(4_000)
    await flush()
    await first.controller.stop()
    running = []

    // The board starts with an earlier time than the switch's last change.
    jest.setSystemTime(at - 30 * MINUTE)
    const second = start(config, { createReader: scriptedReader([rows([row({ active: !wasActive, updatedAt: Date.now() })], { store })]) })
    await flush()

    expect(second.api.actions).toEqual([sent])
    expect(second.controller.isSignalSwitchOn({ plugin: 'homebridge-example', signal: 'door' })).toBe(!wasActive)
  })

  it('pages for a signal after a power cut right after its switch was set by hand, although the clock is behind', async () => {
    const config = resolvedConfig({ alerts: [], signalPlugins: [allowedPlugin('homebridge-example', [signal({ signal: 'door', switch: true, switchName: 'Zone Two' })])] })
    const ref = { plugin: 'homebridge-example', signal: 'door' }
    const first = start(config, { createReader: scriptedReader([rows([row({ active: false, updatedAt: Date.now() })])]) })
    first.controller.setSignalSwitch(ref, true)
    first.controller.setSignalSwitch(ref, false)
    await flush()
    // No read follows, so the state file says that one may still bring an older change.
    await first.controller.stop()
    running = []
    expect((await stateOnDisk(first)).switches['homebridge-example/door']?.unread).toBe(true)

    jest.setSystemTime(Date.now() - 30 * MINUTE)
    const second = start(config, { createReader: scriptedReader([rows([row({ updatedAt: Date.now() })])]) })
    await flush()

    expect(second.controller.isSignalSwitchOn(ref)).toBe(true)
    expect(second.api.actions).toEqual(['trigger homebridge/homebridge-example/door warning'])
  })

  it('keeps what a person set over an older row change read next, and follows every later one, whatever the clock says', async () => {
    const ref = { plugin: 'homebridge-example', signal: 'door' }
    const config = resolvedConfig({ alerts: [], signalPlugins: [allowedPlugin('homebridge-example', [signal({ signal: 'door', switch: true, switchName: 'Zone Two' })])] })
    const at = Date.now()
    const script = [rows([row({ updatedAt: at - 2_000 })])]
    const h = start(config, { createReader: scriptedReader(script) })
    h.controller.setSignalSwitch(ref, false)
    script.push(rows([row({ severity: 'critical', updatedAt: at - 1_000 })]))
    jest.advanceTimersByTime(2_000)
    expect(h.controller.isSignalSwitchOn(ref)).toBe(false)

    script.push(rows([row({ active: false, updatedAt: at - 900 })]), rows([row({ updatedAt: at - 800 })]))
    jest.advanceTimersByTime(4_000)
    await flush()

    expect(h.controller.isSignalSwitchOn(ref)).toBe(true)
  })

  it('lets a signal follow its row once its switch is past the limit, so a page made by hand can end', async () => {
    const switches = (names: string[]): ResolvedConfig => resolvedConfig({
      alerts: [], signalPlugins: [allowedPlugin('homebridge-example', names.map((name) => signal({ signal: name, switch: true, switchName: name })))],
    })
    const names = Array.from({ length: 20 }, (_unused, index) => `s${index}`)
    const quiet = row({ signal: 's19', active: false })
    const first = start(switches(names), { createReader: scriptedReader([rows([quiet])]) })
    first.controller.setSignalSwitch({ plugin: 'homebridge-example', signal: 's19' }, true)
    await flush()
    await first.controller.stop()
    running = []
    const opened = 'trigger homebridge/homebridge-example/s19 warning'
    const resolved = 'resolve homebridge/homebridge-example/s19'
    expect(first.api.actions).toEqual([opened])

    const second = start(switches(['added', ...names]), {
      api: first.api,
      createReader: scriptedReader([rows([quiet]), rows([row({ signal: 's19', updatedAt: Date.now() })]), rows([quiet])]),
    })
    await flush()
    expect(second.api.actions).toEqual([opened, resolved])

    jest.advanceTimersByTime(4_000)
    await flush()
    expect(second.api.actions).toEqual([opened, resolved, opened, resolved])
  })

  it('names a signal that has been active for days at startup, in case its plugin is gone', async () => {
    const config = resolvedConfig({ alerts: [], signalPlugins: [allowedPlugin('homebridge-example', [signal({ signal: 'muted', enabled: false })])] })
    const daysAgo = (days: number): number => Date.now() - days * 24 * 60 * MINUTE
    const h = start(config, {
      createReader: scriptedReader([rows([
        row({ updatedAt: daysAgo(3) }),
        row({ signal: 'window', updatedAt: daysAgo(0.5) }),
        row({ signal: 'closed', active: false, updatedAt: daysAgo(3) }),
        row({ signal: 'muted', updatedAt: daysAgo(3) }),
      ])]),
    })
    await flush()

    expect(h.log.lines('warn')).toEqual([
      'signal store: homebridge-example/door has been active for 3 days. If that plugin no longer runs, '
      + 'its alert stays open until you turn off Allow this plugin to page for it',
    ])
  })

  it('after a corrupt state file, resolves rows that the first read shows closed', async () => {
    writeFileSync(join(dir, STATE_FILE), 'garbage')
    const h = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), {
      createReader: scriptedReader([rows([row({ active: false })])]),
    })
    await flush()

    expect(h.api.actions).toEqual(['resolve homebridge/homebridge-example/door'])
  })

  it('after a corrupt state file, pages a row that turns active before its resolve goes out', async () => {
    writeFileSync(join(dir, STATE_FILE), 'garbage')
    const api = new FakeEventsApi().queue(new Error('network down'))
    const h = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), {
      api,
      createReader: scriptedReader([rows([row({ active: false, severity: 'info' })]), rows([row({ severity: 'info', updatedAt: 2 })])]),
    })
    await flush()
    jest.advanceTimersByTime(2_000)
    h.sleeps.releaseNext()
    await flush()

    expect(h.api.actions).toEqual(['resolve homebridge/homebridge-example/door', 'trigger homebridge/homebridge-example/door info'])
  })

  it('sends an updated trigger when only the summary changes', async () => {
    const h = start(resolvedConfig({ alerts: [], signalPlugins: PLUGINS }), {
      createReader: scriptedReader([rows([row()]), rows([row({ summary: 'Still open', updatedAt: 2 })])]),
    })
    await flush()
    jest.advanceTimersByTime(2_000)
    await flush()

    expect(h.api.actions).toEqual([
      'trigger homebridge/homebridge-example/door warning',
      'trigger homebridge/homebridge-example/door warning',
    ])
    const body = h.api.bodies[1]
    expect(body?.event_action).toBe('trigger')
    if (body?.event_action === 'trigger') {
      expect(body.payload.summary).toBe('Still open')
    }
    expect((await stateOnDisk(h)).rowsSeen['homebridge-example/door'].summary).toBe('Still open')
  })

  it('keeps a configured title when only the plugin text changes', async () => {
    const settings = signal({ signal: 'door', summary: 'Zone Two door open' })
    const h = start(resolvedConfig({ alerts: [], signalPlugins: [allowedPlugin('homebridge-example', [settings])] }), {
      createReader: scriptedReader([rows([row()]), rows([row({ summary: 'Still open', updatedAt: 2 })])]),
    })
    await flush()
    jest.advanceTimersByTime(2_000)
    await flush()

    expect(h.api.bodies).toHaveLength(1)
    const body = h.api.bodies[0]
    expect(body?.event_action).toBe('trigger')
    if (body?.event_action === 'trigger') {
      expect(body.payload.summary).toBe('Zone Two door open')
    }
  })

  it('batches the state file write for a change that only touches the plugin text', async () => {
    const settings = signal({ signal: 'door', summary: 'Zone Two door open' })
    const h = start(resolvedConfig({ alerts: [], signalPlugins: [allowedPlugin('homebridge-example', [settings])] }), {
      createReader: scriptedReader([
        rows([row()]),
        rows([row({ summary: 'Still open', updatedAt: 2 })]),
        rows([row({ summary: 'Open for a while', updatedAt: 3 })]),
      ]),
    })
    await flush()
    await h.store.flush()
    const before = readFileSync(join(dir, STATE_FILE), 'utf8')

    jest.advanceTimersByTime(4_000)
    await flush()
    await h.store.flush()
    expect(readFileSync(join(dir, STATE_FILE), 'utf8')).toBe(before)

    jest.advanceTimersByTime(10_000)
    expect((await stateOnDisk(h)).rowsSeen['homebridge-example/door'].summary).toBe('Open for a while')
  })

  it('writes a batched change on stop', async () => {
    const settings = signal({ signal: 'door', summary: 'Zone Two door open' })
    const h = start(resolvedConfig({ alerts: [], signalPlugins: [allowedPlugin('homebridge-example', [settings])] }), {
      createReader: scriptedReader([rows([row()]), rows([row({ summary: 'Still open', updatedAt: 2 })])]),
    })
    await flush()
    jest.advanceTimersByTime(2_000)
    await flush()

    await h.controller.stop()
    running = running.filter((entry) => entry !== h.controller)

    expect((JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')) as PersistedState).rowsSeen['homebridge-example/door'].summary)
      .toBe('Still open')
  })

  it('leaves the state file alone when it stops to give it to another instance', async () => {
    const settings = signal({ signal: 'door', summary: 'Zone Two door open' })
    const h = start(resolvedConfig({ alerts: [], signalPlugins: [allowedPlugin('homebridge-example', [settings])] }), {
      createReader: scriptedReader([rows([row()]), rows([row({ summary: 'Still open', updatedAt: 2 })])]),
    })
    await flush()
    await h.store.flush()
    const before = readFileSync(join(dir, STATE_FILE), 'utf8')
    jest.advanceTimersByTime(2_000)
    await flush()

    await h.controller.stop({ yieldState: true })
    running = running.filter((entry) => entry !== h.controller)

    expect(readFileSync(join(dir, STATE_FILE), 'utf8')).toBe(before)
  })
})
