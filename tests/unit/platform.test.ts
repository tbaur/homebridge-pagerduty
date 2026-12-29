/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The platform decides which accessories exist. Its failures are the ones a
 * user cannot undo: a tile removed by a config typo takes its room, scenes
 * and automations with it. The HTTP layer is replaced, so nothing here can
 * reach PagerDuty.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { API, Logging, PlatformAccessory, PlatformConfig } from 'homebridge' with { 'resolution-mode': 'import' }

import { AlertController } from '../../src/controller'
import { postJson } from '../../src/delivery/http'
import { PagerDutyPlatform } from '../../src/platform'
import { InstanceLock } from '../../src/state/instance-lock'
import { characteristics, FakeAccessory, FakeHapStatusError, fakeHap, FakeService } from '../helpers/hap'
import { FAKE_ROUTING_KEY } from '../helpers/secrets'
import { accepted } from '../helpers/transport'

jest.mock('../../src/delivery/http', () => ({ postJson: jest.fn() }))

const post = postJson as jest.MockedFunction<typeof postJson>

interface FakeApi {
  api: API
  registered: FakeAccessory[]
  unregistered: FakeAccessory[]
  launch(): void
  shutdown(): Promise<void>
}

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pd-platform-'))
  post.mockImplementation(() => Promise.resolve(accepted()))
})

afterEach(() => {
  jest.useRealTimers()
  // The settings screen is written in the background and may still be landing.
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

function fakeApi(): FakeApi {
  const registered: FakeAccessory[] = []
  const unregistered: FakeAccessory[] = []
  const handlers = new Map<string, (() => void)[]>()
  const api = {
    hap: fakeHap(),
    platformAccessory: FakeAccessory,
    user: { storagePath: () => dir },
    on: (event: string, handler: () => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
    },
    registerPlatformAccessories: (_plugin: string, _platform: string, accessories: FakeAccessory[]) => {
      registered.push(...accessories)
    },
    unregisterPlatformAccessories: (_plugin: string, _platform: string, accessories: FakeAccessory[]) => {
      unregistered.push(...accessories)
    },
  } as unknown as API
  return {
    api,
    registered,
    unregistered,
    launch: () => {
      for (const handler of handlers.get('didFinishLaunching') ?? []) {
        handler()
      }
    },
    shutdown: async () => {
      // Homebridge does not await shutdown, but the test must: the final state
      // write and the settings screen write are real disk I/O, and cleanup
      // would race them on a slow runner. The platform's own stop resolves once
      // both have landed, so wait for exactly that rather than a few turns.
      // The cast reaches a private method; nothing else in a test needs it.
      const stops = jest.spyOn(PagerDutyPlatform.prototype as unknown as { stop(): Promise<void> }, 'stop')
      for (const handler of handlers.get('shutdown') ?? []) {
        handler()
      }
      await Promise.all(stops.mock.results.map((result): unknown => result.value))
      stops.mockRestore()
    },
  }
}

function fakeLog(): Logging & { calls: string[] } {
  const calls: string[] = []
  const record = (level: string) => (message: unknown) => {
    calls.push(`${level} ${String(message)}`)
  }
  const log = record('info') as unknown as Logging & { calls: string[] }
  log.info = record('info')
  log.warn = record('warn')
  log.error = record('error')
  log.debug = record('debug')
  log.success = record('info')
  log.calls = calls
  return log
}

function config(overrides: Record<string, unknown> = {}): PlatformConfig {
  return {
    platform: 'PagerDuty',
    name: 'PagerDuty',
    routingKey: FAKE_ROUTING_KEY,
    alerts: [{ id: 'leak', name: 'Zone One Leak', summary: 'Water detected', levels: [{ severity: 'critical' }] }],
    maintenance: { switch: true },
    ...overrides,
  }
}

function cached(name: string, identity: string, context: Record<string, unknown>): FakeAccessory {
  return new FakeAccessory(name, `uuid:homebridge-pagerduty:${identity}`, { serialNumber: 'SERIAL-0001', ...context })
}

function create(platformConfig: PlatformConfig, restored: FakeAccessory[] = [], fake = fakeApi()): { fake: FakeApi; log: Logging & { calls: string[] }; platform: PagerDutyPlatform } {
  const log = fakeLog()
  const platform = new PagerDutyPlatform(log, platformConfig, fake.api)
  for (const accessory of restored) {
    platform.configureAccessory(accessory as unknown as PlatformAccessory)
  }
  return { fake, log, platform }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/**
 * Wait until a condition holds, yielding to I/O between checks. Background
 * work here is real disk I/O, so no fixed number of turns is enough on a busy
 * runner; Jest's test timeout bounds the wait.
 */
async function waitFor(condition: () => boolean): Promise<void> {
  while (!condition()) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** A file the platform writes in the background, once it exists. Fails after two seconds. */
async function readWhenWritten(path: string): Promise<string> {
  for (let attempt = 0; attempt < 200 && !existsSync(path); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return readFileSync(path, 'utf8')
}

function onOf(accessory: FakeAccessory) {
  return accessory.service('Switch').getCharacteristic(characteristics.On)
}

describe('when not configured', () => {
  it('logs one line, starts nothing, and keeps cached accessories answering No Response', async () => {
    const restored = cached('Zone One Leak Critical', 'alert:leak:critical', { kind: 'alert', alertId: 'leak', severity: 'critical' })
    const { fake, log } = create(config({ routingKey: '' }), [restored])

    fake.launch()

    expect(log.calls.filter((line) => line.startsWith('info '))).toEqual([
      'info no routingKey set; PagerDuty is not started',
    ])
    expect(log.calls).toContain('warn 1 cached accessory(ies) inactive')
    expect(fake.registered).toEqual([])
    expect(fake.unregistered).toEqual([])
    expect(() => onOf(restored).read()).toThrow(FakeHapStatusError)
    await fake.shutdown()
  })
})

describe('when the config is invalid', () => {
  it('disables itself and keeps cached accessories', () => {
    const restored = cached('PagerDuty Maintenance', 'maintenance', { kind: 'maintenance' })
    const { fake, log } = create(config({ routingKey: 'not-a-key' }), [restored])

    fake.launch()

    expect(log.calls).toContain('error routingKey is not a 32-character PagerDuty integration key: copy the Integration Key of an Events API v2 integration')
    expect(log.calls).toContain('error platform disabled; cached accessories kept. Nothing pages until the settings named above are fixed and Homebridge restarts')
    expect(log.calls).not.toContain('info Platform ready')
    expect(fake.unregistered).toEqual([])
    expect(() => onOf(restored).read()).toThrow(FakeHapStatusError)
  })

  it('logs nothing about cached accessories when there are none', () => {
    const { fake, log } = create(config({ routingKey: 'not-a-key' }))

    fake.launch()

    expect(log.calls.some((line) => line.includes('inactive'))).toBe(false)
  })
})

describe('a second instance', () => {
  it('refuses to start on the same Homebridge', async () => {
    const first = create(config())
    const second = create(config(), [], first.fake)

    expect(second.log.calls).toEqual(['error a second PagerDuty platform is configured; only one is supported per Homebridge. This one is disabled: remove the extra PagerDuty block from config.json'])
    first.fake.launch()
    await first.fake.shutdown()
  })
})

describe('when configured', () => {
  it('registers a switch per level, the maintenance switch and the delivery sensor', async () => {
    const { fake, log } = create(config())

    fake.launch()

    expect(fake.registered.map((accessory) => [accessory.displayName, accessory.UUID])).toEqual([
      ['Zone One Leak Critical', 'uuid:homebridge-pagerduty:alert:leak:critical'],
      ['PagerDuty Maintenance', 'uuid:homebridge-pagerduty:maintenance'],
      ['PagerDuty Delivery', 'uuid:homebridge-pagerduty:delivery'],
    ])
    const startup = log.calls.slice(log.calls.findIndex((line) => line.startsWith('info Starting v')))
    expect(startup).toEqual([
      expect.stringMatching(/^info Starting v\S+: region US, source homebridge$/),
      'info Alert switch: leak (critical; new)',
      'info Maintenance switch: PagerDuty Maintenance (new); turns off after 240 min',
      'info Delivery sensor: PagerDuty Delivery (new)',
      'info Platform ready',
    ])
    await fake.shutdown()
  })

  it('lists each allowed plugin in the startup report and the settings screen, before the store has been written', async () => {
    const { fake, log } = create(config({ signals: { 'homebridge-example': { allow: true } } }))

    fake.launch()

    expect(log.calls).toContain('info Signals from homebridge-example: none written yet')
    const screen = JSON.parse(await readWhenWritten(join(dir, '.homebridge-pagerduty-v1.schema.json'))) as {
      dynamicSchemaVersion?: number
      schema: { properties: { signals: { properties: Record<string, unknown> } } }
    }
    expect(screen.dynamicSchemaVersion).toBeUndefined()
    expect(Object.keys(screen.schema.properties.signals.properties)).toEqual(['homebridge-example'])
    await fake.shutdown()
  })

  it('creates a signal switch that pages with the signal\'s settings', async () => {
    const signals = { 'homebridge-example': { allow: true, signals: { door: { switch: true, switchName: 'Zone Two', summary: 'Zone Two door open' } } } }
    const { fake, log } = create(config({ signals }))
    fake.launch()
    const door = fake.registered.find((accessory) => accessory.displayName === 'Zone Two')!

    expect(door.UUID).toBe('uuid:homebridge-pagerduty:signal:homebridge-example/door')
    expect(door.context).toEqual(expect.objectContaining({ kind: 'signal', signal: { plugin: 'homebridge-example', signal: 'door' } }))
    expect(log.calls).toContain('info Signal switch: Zone Two (new) for homebridge-example/door')
    expect(onOf(door).read()).toBe(false)

    await onOf(door).write(true)
    await settle()

    expect(onOf(door).read()).toBe(true)
    expect(post.mock.calls[0][1]).toEqual(expect.objectContaining({
      event_action: 'trigger',
      dedup_key: 'homebridge/homebridge-example/door',
      payload: expect.objectContaining({ summary: 'Zone Two door open', severity: 'critical' }) as unknown,
    }))
    await fake.shutdown()
  })

  it('removes a signal switch when its plugin is no longer allowed', async () => {
    const restored = cached('Zone Two', 'signal:homebridge-example/door', { kind: 'signal', signal: { plugin: 'homebridge-example', signal: 'door' } })
    const { fake } = create(config({ signals: { 'homebridge-example': { allow: false, signals: { door: { switch: true } } } } }), [restored])

    fake.launch()

    expect(fake.unregistered).toEqual([restored])
    await fake.shutdown()
  })

  it('reports restored accessories without the new tag, and says ready last', async () => {
    const restored = cached('PagerDuty Maintenance', 'maintenance', { kind: 'maintenance' })
    const { fake, log } = create(config({ options: { diagnosticsInterval: 30 } }), [restored])

    fake.launch()

    expect(log.calls).toContain('info Maintenance switch: PagerDuty Maintenance; turns off after 240 min')
    const diagnostics = log.calls.findIndex((line) => line.startsWith('info Diagnostics start:'))
    expect(diagnostics).toBeGreaterThan(-1)
    expect(log.calls.indexOf('info Platform ready')).toBe(diagnostics + 1)
    expect(log.calls.at(-1)).toBe('info Platform ready')
    await fake.shutdown()
  })

  it('echoes the settings in effect at diagnostics start, not the ones typed', async () => {
    const { fake, log } = create(config({ region: 'EU', options: { diagnosticsInterval: 5, structuredLogs: true } }))

    fake.launch()

    const json = log.calls.find((line) => line.startsWith('info {"msg":"diagnostics.start"'))
    expect((JSON.parse(json!.slice('info '.length)) as { config: unknown }).config).toEqual(expect.objectContaining({ region: 'us', diagnosticsInterval: 30 }))
    await fake.shutdown()
  })

  it('pages from a HomeKit write and shows the new state', async () => {
    const { fake } = create(config())
    fake.launch()
    const leak = fake.registered[0]

    await onOf(leak).write(true)
    await settle()

    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0][1]).toEqual(expect.objectContaining({ event_action: 'trigger', dedup_key: 'homebridge/leak' }))
    expect(onOf(leak).read()).toBe(true)
    expect(onOf(leak).value).toBe(true)

    const maintenance = fake.registered[1]
    await onOf(maintenance).write(true)
    expect(onOf(maintenance).read()).toBe(true)
    expect(fake.registered[2].service('ContactSensor').getCharacteristic(characteristics.ContactSensorState).read()).toBe(0)
    await fake.shutdown()
  })

  it('adopts a cached accessory, renaming it in place', async () => {
    const restored = cached('Old Name', 'alert:leak:critical', { kind: 'alert', alertId: 'leak', severity: 'critical' })
    const { fake, log } = create(config(), [restored])

    fake.launch()

    expect(fake.registered.map((accessory) => accessory.displayName)).toEqual(['PagerDuty Maintenance', 'PagerDuty Delivery'])
    expect(restored.displayNameUpdates).toEqual(['Zone One Leak Critical'])
    expect(restored.context.serialNumber).toBe('SERIAL-0001')
    expect(log.calls).toContain('info Alert switch: leak (critical; renamed Old Name to Zone One Leak Critical)')
    expect(log.calls.filter((line) => line.includes('Old Name'))).toHaveLength(1)
    await fake.shutdown()
  })

  it('renames the maintenance switch and delivery sensor in place, keeping their HomeKit identity', async () => {
    const maintenance = cached('PagerDuty Maintenance', 'maintenance', { kind: 'maintenance' })
    const delivery = cached('PagerDuty Delivery', 'delivery', { kind: 'delivery' })
    const { fake, log } = create(config({
      maintenance: { switch: true, name: 'House Work' },
      options: { deliveryFaultSensorName: 'Paging Health' },
    }), [maintenance, delivery])

    fake.launch()

    expect(maintenance.displayNameUpdates).toEqual(['House Work'])
    expect(delivery.displayNameUpdates).toEqual(['Paging Health'])
    expect(log.calls).toContain('info Maintenance switch: House Work (renamed from PagerDuty Maintenance); turns off after 240 min')
    expect(log.calls).toContain('info Delivery sensor: Paging Health (renamed from PagerDuty Delivery)')
    expect(fake.unregistered).toEqual([])
    expect(fake.registered.map((accessory) => accessory.displayName)).toEqual(['Zone One Leak Critical'])
    await fake.shutdown()
  })

  it('removes only accessories whose alert was removed from config', async () => {
    const stale = cached('Smoke', 'alert:smoke:critical', { kind: 'alert', alertId: 'smoke', severity: 'critical' })
    const delivery = cached('PagerDuty Delivery', 'delivery', { kind: 'delivery' })
    const { fake, log } = create(config({ options: { deliveryFaultSensor: false } }), [stale, delivery])

    fake.launch()

    expect(fake.unregistered).toEqual([stale, delivery])
    expect(log.calls).toContain('info removing Smoke')
    await fake.shutdown()
  })

  it('keeps a held alert\'s accessory registered, answering No Response', async () => {
    const held = cached('Freezer', 'alert:freezer:critical', { kind: 'alert', alertId: 'freezer', severity: 'critical' })
    const alerts = [
      { id: 'leak', name: 'Zone One Leak', summary: 'Water detected', levels: [{ severity: 'critical' }] },
      { id: 'freezer', name: 'Freezer', summary: '', levels: [{ severity: 'critical' }] },
    ]
    const { fake, log } = create(config({ alerts }), [held])

    fake.launch()

    expect(fake.unregistered).toEqual([])
    expect(() => onOf(held).read()).toThrow(FakeHapStatusError)
    expect(log.calls.some((line) => line.startsWith('warn alert freezer is held until fixed'))).toBe(true)
    await fake.shutdown()
  })

  it.each<[string, unknown]>([
    ['an id that no longer fits', { id: 'Freezer', name: 'Freezer', summary: 's', levels: [{ severity: 'critical' }] }],
    ['no id', { name: 'Freezer', summary: 's', levels: [{ severity: 'critical' }] }],
    ['an entry that is not an object', null],
    ['an id that another alert has', { id: 'leak', name: 'Freezer', summary: 's', levels: [{ severity: 'critical' }] }],
  ])('keeps the switch of an alert that was damaged into %s, answering No Response', async (_name, entry) => {
    const freezer = cached('Freezer', 'alert:freezer:critical', { kind: 'alert', alertId: 'freezer', severity: 'critical' })
    const oldLevel = cached('Leak Info', 'alert:leak:info', { kind: 'alert', alertId: 'leak', severity: 'info' })
    const alerts = [{ id: 'leak', name: 'Zone One Leak', summary: 'Water detected', levels: [{ severity: 'critical' }] }, entry]
    const { fake } = create(config({ alerts }), [freezer, oldLevel])

    fake.launch()

    // A level that a readable alert no longer has is still a removal.
    expect(fake.unregistered).toEqual([oldLevel])
    expect(() => onOf(freezer).read()).toThrow(FakeHapStatusError)
    await expect(onOf(freezer).write(true)).rejects.toThrow(FakeHapStatusError)
    await fake.shutdown()
  })

  it.each<[string, Record<string, unknown>]>([
    ['an alert', { alerts: [{ id: 'leak', name: 'Zone One Leak', summary: '', levels: [{ severity: 'critical' }] }] }],
    ['an alert that cannot be identified', { alerts: [null] }],
    ['the maintenance switch', { maintenance: { switch: 'true' } }],
    ['every signal', { signals: 'x' }],
    ['a plugin\'s signals', { signals: { 'homebridge-example': { allow: 'true' } } }],
    ['a plugin\'s signal switches', { signals: { 'homebridge-example': { allow: true, signals: 'x' } } }],
    ['one signal switch', { signals: { 'homebridge-example': { allow: true, signals: { door: { switch: 'yes' } } } } }],
    ['a signal switch past the limit', {
      signals: { 'homebridge-example': { allow: true, signals: Object.fromEntries(Array.from({ length: 21 }, (_unused, index) => [`s${index}`, { switch: true }])) } },
    }],
  ])('keeps an accessory whose context is damaged while %s is held, answering No Response', async (_name, overrides) => {
    const damaged = new FakeAccessory('Freezer', 'uuid:other', { kind: 'alert', alertId: 7 })
    damaged.addService(new FakeService('Switch', 'Freezer'))
    const { fake } = create(config(overrides), [damaged])

    fake.launch()

    expect(fake.unregistered).toEqual([])
    expect(() => onOf(damaged).read()).toThrow(FakeHapStatusError)
    await fake.shutdown()
  })

  it('removes an accessory whose context is damaged when nothing is held', async () => {
    const damaged = new FakeAccessory('Freezer', 'uuid:other', { kind: 'alert', alertId: 7 })
    const { fake } = create(config(), [damaged])

    fake.launch()

    expect(fake.unregistered).toEqual([damaged])
    await fake.shutdown()
  })

  it('keeps the maintenance switch when its setting cannot be read, answering No Response', async () => {
    const held = cached('PagerDuty Maintenance', 'maintenance', { kind: 'maintenance' })
    const { fake, log } = create(config({ maintenance: { switch: 'true' } }), [held])

    fake.launch()

    expect(fake.unregistered).toEqual([])
    expect(() => onOf(held).read()).toThrow(FakeHapStatusError)
    expect(log.calls).toContain('warn maintenance.switch is not true or false; the maintenance switch is kept as it is until fixed')
    await fake.shutdown()
  })

  it('keeps a signal switch that a new one pushed past the cap, answering No Response', async () => {
    const names = ['added', ...Array.from({ length: 20 }, (_unused, index) => `s${index}`)]
    const last = cached('S19', 'signal:homebridge-example/s19', { kind: 'signal', signal: { plugin: 'homebridge-example', signal: 's19' } })
    const signals = { 'homebridge-example': { allow: true, signals: Object.fromEntries(names.map((name) => [name, { switch: true }])) } }
    const { fake } = create(config({ signals }), [last])

    fake.launch()

    expect(fake.unregistered).toEqual([])
    expect(() => onOf(last).read()).toThrow(FakeHapStatusError)
    await fake.shutdown()
  })

  it('refuses reads and writes once it is stopping, rather than dropping a write and answering success', async () => {
    const { fake } = create(config())
    fake.launch()
    const [leak, maintenance, delivery] = fake.registered
    const contact = delivery.service('ContactSensor').getCharacteristic(characteristics.ContactSensorState)

    const stopping = fake.shutdown()

    await expect(onOf(leak).write(true)).rejects.toThrow(FakeHapStatusError)
    await expect(onOf(maintenance).write(true)).rejects.toThrow(FakeHapStatusError)
    expect(() => onOf(leak).read()).toThrow(FakeHapStatusError)
    expect(() => contact.read()).toThrow(FakeHapStatusError)
    await stopping
    expect(post).not.toHaveBeenCalled()
  })

  it('keeps a held signal\'s switch registered, answering No Response', async () => {
    const held = cached('Sump', 'signal:homebridge-example/sump-high', { kind: 'signal', signal: { plugin: 'homebridge-example', signal: 'sump-high' } })
    const signals = { 'homebridge-example': { allow: true, signals: { 'sump-high': { switch: 'yes' } } } }
    const { fake } = create(config({ signals }), [held])

    fake.launch()

    expect(fake.unregistered).toEqual([])
    expect(() => onOf(held).read()).toThrow(FakeHapStatusError)
    await fake.shutdown()
  })

  it('waits while another live instance holds the storage directory, then starts once it is gone', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
    try {
      const lockPath = join(dir, 'homebridge-pagerduty', 'instance.lock')
      mkdirSync(join(dir, 'homebridge-pagerduty'), { recursive: true })
      writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, heartbeatAt: Date.now() }))
      const restored = cached('Zone One Leak', 'alert:leak:critical', { kind: 'alert', alertId: 'leak', severity: 'critical' })
      const { fake, log } = create(config(), [restored])

      fake.launch()
      expect(log.calls.filter((line) => line.startsWith('error'))).toEqual([
        `error another homebridge-pagerduty instance (pid ${process.ppid}) is using this storage directory. `
        + 'Only one may run per Homebridge install; this one waits, and its accessories show No Response',
      ])
      expect(() => onOf(restored).read()).toThrow(FakeHapStatusError)

      jest.advanceTimersByTime(30_000)
      expect(log.calls).not.toContain('info Platform ready')

      rmSync(lockPath)
      jest.advanceTimersByTime(30_000)
      expect(log.calls).toContain('info the other instance is gone; starting')
      expect(log.calls.at(-1)).toBe('info Platform ready')
      expect(onOf(restored).read()).toBe(false)
      expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toEqual(expect.objectContaining({ pid: process.pid }))

      await fake.shutdown()
      // The lock goes last, after the settings screen's final write.
      await waitFor(() => !existsSync(lockPath))
      expect(existsSync(lockPath)).toBe(false)
    } finally {
      jest.useRealTimers()
    }
  })

  it('steps back when another instance takes the lock, and starts again once it is gone', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
    const stops = jest.spyOn(AlertController.prototype, 'stop')
    try {
      const lockPath = join(dir, 'homebridge-pagerduty', 'instance.lock')
      const { fake, log } = create(config())
      fake.launch()
      const leak = fake.registered[0]
      expect(onOf(leak).read()).toBe(false)

      writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, heartbeatAt: Date.now() }))
      jest.advanceTimersByTime(30_000)
      // Nobody runs from this moment, so a write now must not look accepted.
      expect(() => onOf(leak).read()).toThrow(FakeHapStatusError)
      await expect(onOf(leak).write(true)).rejects.toThrow(FakeHapStatusError)
      // Stepping back waits for the final state write.
      await waitFor(() => log.calls.some((line) => line.endsWith('cached accessory(ies) inactive')))
      expect(log.calls.filter((line) => line.startsWith('error'))).toEqual([
        `error another homebridge-pagerduty instance (pid ${process.ppid}) took this storage directory's lock. `
        + 'This one stops sending and waits, so the two do not overwrite each other\'s state',
      ])
      expect(stops).toHaveBeenCalledTimes(1)
      expect(() => onOf(leak).read()).toThrow(FakeHapStatusError)

      rmSync(lockPath)
      jest.advanceTimersByTime(30_000)
      expect(log.calls).toContain('info the other instance is gone; starting')
      expect(log.calls.at(-1)).toBe('info Platform ready')
      expect(onOf(leak).read()).toBe(false)
      await fake.shutdown()
    } finally {
      stops.mockRestore()
      jest.useRealTimers()
    }
  })

  it('keeps going when a heartbeat cannot read the lock, and keeps waiting when a retry cannot', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
    try {
      const lockPath = join(dir, 'homebridge-pagerduty', 'instance.lock')
      const running = create(config())
      running.fake.launch()
      rmSync(lockPath)
      mkdirSync(lockPath)
      jest.advanceTimersByTime(30_000)
      expect(running.log.calls.some((line) => line.startsWith('debug instance lock heartbeat failed'))).toBe(true)
      expect(running.log.calls.filter((line) => line.startsWith('error'))).toEqual([])
      await running.fake.shutdown()

      rmSync(lockPath, { recursive: true })
      writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, heartbeatAt: Date.now() }))
      const waiting = create(config())
      waiting.fake.launch()
      rmSync(lockPath)
      mkdirSync(lockPath)
      jest.advanceTimersByTime(30_000)
      expect(waiting.log.calls.some((line) => line.startsWith('debug instance lock could not be checked'))).toBe(true)
      expect(waiting.log.calls).not.toContain('info Platform ready')
      rmSync(lockPath, { recursive: true })
      await waiting.fake.shutdown()
    } finally {
      jest.useRealTimers()
    }
  })

  it('starts without the lock when it cannot be checked, so the real cause is reported', async () => {
    writeFileSync(join(dir, 'homebridge-pagerduty'), 'in the way')
    const { fake, log } = create(config())

    fake.launch()

    expect(log.calls.some((line) => line.startsWith('warn instance lock could not be checked'))).toBe(true)
    expect(log.calls.some((line) => line.startsWith('error saved state could not be loaded'))).toBe(true)
    await fake.shutdown()
  })

  it('keeps trying to take a lock it started without, then holds it as usual', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
    const failed = (): never => {
      throw Object.assign(new Error('i/o error'), { code: 'EIO' })
    }
    jest.spyOn(InstanceLock.prototype, 'acquire').mockImplementationOnce(failed).mockImplementationOnce(failed)
    const stops = jest.spyOn(AlertController.prototype, 'stop')
    try {
      const lockPath = join(dir, 'homebridge-pagerduty', 'instance.lock')
      const { fake, log } = create(config())
      fake.launch()
      expect(log.calls).toContain('warn instance lock could not be checked (i/o error (EIO)); starting without it')
      expect(log.calls.at(-1)).toBe('info Platform ready')
      expect(existsSync(lockPath)).toBe(false)

      jest.advanceTimersByTime(30_000)
      expect(log.calls).toContain('debug instance lock could not be checked (i/o error (EIO)); still running without it')
      expect(existsSync(lockPath)).toBe(false)

      jest.advanceTimersByTime(30_000)
      expect(log.calls).toContain('info instance lock taken')
      expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toEqual(expect.objectContaining({ pid: process.pid }))
      expect(onOf(fake.registered[0]).read()).toBe(false)

      // Held now, so it checks the owner like any holder, and steps back if it lost.
      writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, heartbeatAt: Date.now() }))
      jest.advanceTimersByTime(30_000)
      await waitFor(() => log.calls.some((line) => line.endsWith('cached accessory(ies) inactive')))
      expect(log.calls.filter((line) => line.startsWith('error'))).toEqual([
        `error another homebridge-pagerduty instance (pid ${process.ppid}) took this storage directory's lock. `
        + 'This one stops sending and waits, so the two do not overwrite each other\'s state',
      ])
      expect(stops).toHaveBeenCalledTimes(1)
      rmSync(lockPath)
      await fake.shutdown()
    } finally {
      stops.mockRestore()
      jest.useRealTimers()
    }
  })

  it('steps back when a live instance holds the lock it started without', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
    jest.spyOn(InstanceLock.prototype, 'acquire').mockImplementationOnce(() => {
      throw Object.assign(new Error('i/o error'), { code: 'EIO' })
    })
    const stops = jest.spyOn(AlertController.prototype, 'stop')
    try {
      const lockPath = join(dir, 'homebridge-pagerduty', 'instance.lock')
      const { fake, log } = create(config())
      fake.launch()
      const leak = fake.registered[0]
      expect(onOf(leak).read()).toBe(false)

      writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, heartbeatAt: Date.now() }))
      jest.advanceTimersByTime(30_000)
      // Stepping back waits for the final state write.
      await waitFor(() => log.calls.some((line) => line.endsWith('cached accessory(ies) inactive')))
      expect(log.calls.filter((line) => line.startsWith('error'))).toEqual([
        `error another homebridge-pagerduty instance (pid ${process.ppid}) took this storage directory's lock. `
        + 'This one stops sending and waits, so the two do not overwrite each other\'s state',
      ])
      expect(stops).toHaveBeenCalledTimes(1)
      expect(() => onOf(leak).read()).toThrow(FakeHapStatusError)
      expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toEqual({ pid: process.ppid, heartbeatAt: expect.any(Number) as unknown })

      rmSync(lockPath)
      jest.advanceTimersByTime(30_000)
      expect(log.calls).toContain('info the other instance is gone; starting')
      expect(log.calls.at(-1)).toBe('info Platform ready')
      expect(onOf(leak).read()).toBe(false)
      await fake.shutdown()
    } finally {
      stops.mockRestore()
      jest.useRealTimers()
    }
  })

  it('ignores a cached accessory with an unreadable context', async () => {
    const broken = new FakeAccessory('Mystery', 'uuid:other', { kind: 'thermostat' })
    const { fake } = create(config({ routingKey: undefined }), [broken])

    fake.launch()

    expect(broken.services).toEqual([])
    await fake.shutdown()
  })

  it('answers No Response for a cached accessory whose context cannot be read, instead of storing writes', async () => {
    const broken = new FakeAccessory('Mystery', 'uuid:other', { kind: 'thermostat' })
    broken.addService(new FakeService('Switch', 'Mystery'))
    broken.addService(new FakeService('ContactSensor', 'Mystery'))
    const { fake } = create(config({ routingKey: undefined }), [broken])

    fake.launch()

    expect(() => onOf(broken).read()).toThrow(FakeHapStatusError)
    await expect(onOf(broken).write(true)).rejects.toThrow(FakeHapStatusError)
    expect(() => broken.service('ContactSensor').getCharacteristic(characteristics.ContactSensorState).read()).toThrow(FakeHapStatusError)
    await fake.shutdown()
  })

  it('warns about duplicate names', async () => {
    const alerts = [
      { id: 'a', name: 'Same', summary: 's', levels: [{ severity: 'critical' }] },
      { id: 'b', name: 'Same', summary: 's', levels: [{ severity: 'critical' }] },
    ]
    const { fake, log } = create(config({ alerts }))

    fake.launch()

    expect(log.calls).toContain('warn duplicate name: Same Critical (2)')
    await fake.shutdown()
  })

  it('says when it is a dry run', async () => {
    const { fake, log } = create(config({ options: { dryRun: true } }))

    fake.launch()

    expect(log.calls.some((line) => /^info Starting v\S+ \(dry run: nothing is sent\): /.test(line))).toBe(true)
    await fake.shutdown()
  })

  it('disables itself, keeping cached accessories, when the state file cannot be read', () => {
    mkdirSync(join(dir, 'homebridge-pagerduty', 'state.json'), { recursive: true })
    const restored = cached('Zone One Leak Critical', 'alert:leak:critical', { kind: 'alert', alertId: 'leak', severity: 'critical' })
    const { fake, log } = create(config(), [restored])

    fake.launch()

    expect(log.calls.some((line) => line.startsWith('error saved state could not be loaded: state file could not be read'))).toBe(true)
    expect(log.calls).not.toContain('info Platform ready')
    expect(fake.registered).toEqual([])
    expect(() => onOf(restored).read()).toThrow(FakeHapStatusError)
  })
})

describe('diagnostics', () => {
  it('logs start, heartbeat, health transitions and stop, with JSON when asked', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
    post.mockImplementation(() => Promise.resolve({ status: 503, body: '', headers: {} }))
    const { fake, log } = create(config({ options: { diagnosticsInterval: 30, structuredLogs: true } }))
    fake.launch()
    expect(log.calls.filter((line) => line.startsWith('info Diagnostics start: healthy'))).toHaveLength(1)

    jest.advanceTimersByTime(30_000)
    const leak = fake.registered[0]
    await onOf(leak).write(true)
    await settle()
    jest.advanceTimersByTime(30_000)
    await fake.shutdown()

    expect(log.calls).toContain('warn Health degraded: degraded [pagerDutyUnreachable]')
    expect(log.calls.some((line) => line.startsWith('info Health: healthy | open 0'))).toBe(true)
    expect(log.calls.some((line) => line.startsWith('info Diagnostics stop: degraded'))).toBe(true)
    expect(log.calls.some((line) => line.startsWith('info {"msg":"diagnostics.start"'))).toBe(true)
    expect(log.calls.join('\n')).not.toContain(FAKE_ROUTING_KEY)
  })

  it('logs a recovery when health returns', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
    post.mockImplementationOnce(() => Promise.resolve({ status: 400, body: '', headers: {} }))
    const { fake, log } = create(config({ options: { diagnosticsInterval: 30 } }))
    fake.launch()
    const leak = fake.registered[0]

    await onOf(leak).write(true)
    await settle()
    jest.advanceTimersByTime(30_000)
    await onOf(leak).write(false)
    await settle()
    jest.advanceTimersByTime(30_000)
    await fake.shutdown()

    expect(log.calls).toContain('warn Health degraded: degraded [deliveryFault, eventRejected]')
    expect(log.calls).toContain('info Health recovered: healthy')
  })
})
