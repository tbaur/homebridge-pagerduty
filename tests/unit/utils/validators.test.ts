/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Validation decides what a mistake in config.json costs. The expensive
 * outcomes are the ones pinned here: a typo must never resolve a live
 * incident, delete a tile, or put the routing key into a log line.
 */

import type { PagerDutyPlatformConfig, ResolvedConfig, SignalPluginConfig } from '../../../src/types'
import {
  HOMEKIT_NAME_PATTERN,
  homeKitName,
  levelSwitchName,
  resolveAccessories,
  resolveDiagnosticsIntervalSec,
  validateConfig,
} from '../../../src/utils/validators'
import { allowedPlugin, resolvedConfig, signal } from '../../helpers/config'
import { FAKE_ROUTING_KEY } from '../../helpers/secrets'

function base(overrides: Partial<PagerDutyPlatformConfig> = {}): PagerDutyPlatformConfig {
  return {
    platform: 'PagerDuty',
    name: 'PagerDuty',
    routingKey: FAKE_ROUTING_KEY,
    alerts: [{ id: 'leak', name: 'Leak', summary: 'Water detected', levels: [{ severity: 'critical' }] }],
    ...overrides,
  }
}

function ok(raw: unknown): ResolvedConfig {
  const result = validateConfig(raw)
  if (result.status !== 'ok' || result.config === undefined) {
    throw new Error(`expected ok, got ${result.status}: ${result.errors.join('; ')}`)
  }
  return result.config
}

describe('validateConfig: the routing key', () => {
  it.each([[undefined], [null], [''], ['   ']])('treats %p as not configured', (routingKey) => {
    const result = validateConfig(base({ routingKey }))

    expect(result.status).toBe('notConfigured')
    expect(result.errors).toEqual([])
  })

  it('rejects a key of the wrong shape without quoting it', () => {
    const result = validateConfig(base({ routingKey: 'short-key-value' }))

    expect(result.status).toBe('invalid')
    expect(result.errors).toEqual(['routingKey is not a 32-character PagerDuty integration key: copy the Integration Key of an Events API v2 integration'])
    expect(JSON.stringify(result)).not.toContain('short-key-value')
  })

  it('rejects a key that is not a string', () => {
    expect(validateConfig(base({ routingKey: 42 })).errors).toEqual(['routingKey must be a string'])
  })

  it('trims a pasted key and says so without quoting it', () => {
    const result = validateConfig(base({ routingKey: `  ${FAKE_ROUTING_KEY}\n` }))

    expect(result.config?.routingKey).toBe(FAKE_ROUTING_KEY)
    expect(result.warnings).toEqual(['routingKey had surrounding whitespace; trimmed'])
    expect(JSON.stringify(result.warnings)).not.toContain(FAKE_ROUTING_KEY)
  })

  it('rejects a missing platform block', () => {
    expect(validateConfig(undefined)).toEqual({ status: 'invalid', errors: ['platform configuration is missing'], warnings: [] })
  })
})

describe('validateConfig: platform fields', () => {
  it('fills in defaults', () => {
    const config = ok(base({ alerts: undefined }))

    expect(config).toEqual(expect.objectContaining({
      region: 'us',
      source: 'homebridge',
      alerts: [],
      heldAlertIds: [],
      holdsUnlistedAlerts: false,
      heldMaintenance: false,
      maintenance: { switch: false, name: 'PagerDuty Maintenance', maxMinutes: 240 },
      signalPlugins: [],
      heldSignals: { all: false, plugins: [], switches: { plugins: [], signals: [] } },
      options: {
        deliveryFaultSensor: true,
        deliveryFaultSensorName: 'PagerDuty Delivery',
        dryRun: false,
        diagnosticsInterval: 0,
        structuredLogs: false,
      },
    }))
  })

  it('accepts the eu region and falls back to us for anything else', () => {
    expect(ok(base({ region: 'eu' })).region).toBe('eu')

    const result = validateConfig(base({ region: 'apac' }))
    expect(result.config?.region).toBe('us')
    expect(result.warnings).toEqual(['region apac is not us or eu; using us'])
  })

  it('makes a source that is set but invalid fatal, because guessing one could merge alerts with another install', () => {
    expect(validateConfig(base({ source: 'has space' })).errors)
      .toEqual(['source must be 1-32 letters, digits, dot, underscore or hyphen'])
    expect(validateConfig(base({ source: 7 })).status).toBe('invalid')
    expect(validateConfig(base({ source: 's'.repeat(33) })).status).toBe('invalid')
    expect(ok(base({ source: 'cabin.v2' })).source).toBe('cabin.v2')
  })

  it.each([[null], [''], ['   ']])('uses the default source for %p, with a warning, so every alert still pages', (source) => {
    const result = validateConfig(base({ source }))

    expect(result.status).toBe('ok')
    expect(result.config?.source).toBe('homebridge')
    expect(result.config?.alerts.map((alert) => alert.id)).toEqual(['leak'])
    expect(result.warnings).toEqual(['source is blank; using homebridge'])
  })

  it('clamps maintenance.maxMinutes into range and defaults a non-number', () => {
    const low = validateConfig(base({ maintenance: { switch: true, maxMinutes: 1 } }))
    expect(low.config?.maintenance).toEqual({ switch: true, name: 'PagerDuty Maintenance', maxMinutes: 15 })
    expect(low.warnings).toEqual(['maintenance.maxMinutes clamped to 15'])

    expect(ok(base({ maintenance: { maxMinutes: 99_999 } })).maintenance.maxMinutes).toBe(10_080)
    expect(validateConfig(base({ maintenance: { maxMinutes: 'long' } })).warnings)
      .toEqual(['maintenance.maxMinutes is not a number; using 240'])
  })

  it.each([[{ switch: 'true' }], [{ switch: 1 }], ['on'], [[]]])('holds the maintenance switch when %j cannot be read, because removing it takes its automations', (maintenance) => {
    const result = validateConfig(base({ maintenance }))

    expect(result.status).toBe('ok')
    expect(result.config?.heldMaintenance).toBe(true)
    expect(result.config?.maintenance.switch).toBe(false)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toMatch(/^maintenance(\.switch)? is not (true or false|an object); the maintenance switch is kept as it is until fixed$/)
  })

  it.each([[undefined], [null], [{ switch: null }], [{ switch: false }]])('reads maintenance %j as turned off, not held', (maintenance) => {
    const result = validateConfig(base({ maintenance }))

    expect(result.config?.heldMaintenance).toBe(false)
    expect(result.warnings).toEqual([])
  })

  it('names each checkbox that is not true or false, because reading "true" as off sends real pages', () => {
    const result = validateConfig(base({
      options: { dryRun: 'true', structuredLogs: 1, deliveryFaultSensor: 'false' },
      alerts: [{ id: 'leak', name: 'Leak', summary: 'Water detected', levels: [{ severity: 'critical' }], bypassMaintenance: 'true' }],
    }))

    expect(result.config?.options).toEqual(expect.objectContaining({ dryRun: false, structuredLogs: false, deliveryFaultSensor: true }))
    expect(result.config?.alerts[0].bypassMaintenance).toBe(false)
    expect(result.warnings).toEqual([
      'alert leak: bypassMaintenance is not true or false; using false',
      'options.deliveryFaultSensor is not true or false; using true',
      'options.dryRun is not true or false; using false',
      'options.structuredLogs is not true or false; using false',
    ])
    expect(validateConfig(base({ options: 'dryRun' })).warnings).toEqual(['options is not an object; using the defaults'])
  })

  it('reads options', () => {
    const options = {
      deliveryFaultSensor: false,
      deliveryFaultSensorName: 'Paging Health',
      dryRun: true,
      diagnosticsInterval: 60,
      structuredLogs: true,
    }

    expect(ok(base({ options })).options).toEqual(options)
  })

  it('trims user-chosen names for the maintenance switch and delivery sensor', () => {
    const config = ok(base({
      maintenance: { switch: true, name: '  House Work  ' },
      options: { deliveryFaultSensorName: ' Paging Health ' },
    }))

    expect(config.maintenance.name).toBe('House Work')
    expect(config.options.deliveryFaultSensorName).toBe('Paging Health')
  })

  it('keeps the default name for a blank one, and warns about an unusable one', () => {
    expect(ok(base({ maintenance: { name: '   ' } })).maintenance.name).toBe('PagerDuty Maintenance')

    const result = validateConfig(base({
      maintenance: { name: 'x'.repeat(65) },
      options: { deliveryFaultSensorName: 7 },
    }))
    expect(result.config?.maintenance.name).toBe('PagerDuty Maintenance')
    expect(result.config?.options.deliveryFaultSensorName).toBe('PagerDuty Delivery')
    expect(result.warnings).toEqual([
      'maintenance.name is longer than 64 characters; using PagerDuty Maintenance',
      'options.deliveryFaultSensorName is not text; using PagerDuty Delivery',
    ])
    expect(validateConfig(base({ maintenance: { name: 'Bad\nName' } })).warnings)
      .toEqual(['maintenance.name contains control characters; using PagerDuty Maintenance'])
  })
})

describe('validateConfig: plugin signals', () => {
  const settings = (patch: Record<string, unknown>): PagerDutyPlatformConfig => base({
    signals: { 'homebridge-example': { allow: true, signals: { 'cloud-offline': patch } } },
  })

  it('resolves an untouched signal to the plugin\'s own settings', () => {
    expect(ok(settings({})).signalPlugins).toEqual([{
      plugin: 'homebridge-example',
      allow: true,
      signals: [{
        plugin: 'homebridge-example',
        signal: 'cloud-offline',
        enabled: true,
        bypassMaintenance: false,
        switch: false,
        switchName: 'Cloud Offline',
      }],
    }])
  })

  it('resolves every setting a user can change', () => {
    const patch = { enabled: false, summary: '  Cloud is down  ', severity: 'error', bypassMaintenance: true, switch: true, switchName: 'Example Cloud' }

    expect(ok(settings(patch)).signalPlugins[0].signals[0]).toEqual({
      plugin: 'homebridge-example',
      signal: 'cloud-offline',
      enabled: false,
      summary: 'Cloud is down',
      severity: 'error',
      bypassMaintenance: true,
      switch: true,
      switchName: 'Example Cloud',
    })
  })

  it('treats a blank title and the plugin severity as no override', () => {
    const signal = ok(settings({ summary: '  ', severity: 'plugin' })).signalPlugins[0].signals[0]

    expect(signal).not.toHaveProperty('summary')
    expect(signal).not.toHaveProperty('severity')
  })

  it.each<[string, Record<string, unknown>, string]>([
    ['a title that is not text', { summary: 5 }, 'signals.homebridge-example.signals.cloud-offline.summary is not text; using the plugin\'s text'],
    ['a title with a newline', { summary: 'a\nb' }, 'signals.homebridge-example.signals.cloud-offline.summary contains control characters; using the plugin\'s text'],
    ['a title that is too long', { summary: 's'.repeat(1025) }, 'signals.homebridge-example.signals.cloud-offline.summary is longer than 1024 characters; using the plugin\'s text'],
    ['a bad severity', { severity: 'urgent' }, 'signals.homebridge-example.signals.cloud-offline.severity urgent is not a severity; using the plugin\'s'],
    ['a bad switch name', { switchName: 'a\u0007b' }, 'signals.homebridge-example.signals.cloud-offline.switchName contains control characters; using Cloud Offline'],
  ])('warns about %s and keeps the plugin\'s value', (_name, patch, warning) => {
    const result = validateConfig(settings(patch))

    expect(result.status).toBe('ok')
    expect(result.warnings).toEqual([warning])
  })

  it('maps a scoped package back from its config key', () => {
    expect(ok(base({ signals: { '@scope:homebridge-x': { allow: true } } })).signalPlugins)
      .toEqual([{ plugin: '@scope/homebridge-x', allow: true, signals: [] }])
  })

  it('keeps a plugin that is not allowed, so its saved settings survive', () => {
    expect(ok(base({ signals: { 'homebridge-example': { signals: { door: {} } } } })).signalPlugins[0])
      .toEqual(expect.objectContaining({ plugin: 'homebridge-example', allow: false }))
  })

  it('skips unusable keys and entries without failing the config', () => {
    const result = validateConfig(base({
      signals: {
        'Bad Name': { allow: true },
        'homebridge-pagerduty': { allow: true },
        'a:b:c': { allow: true },
        'homebridge-list': [],
        'homebridge-example': { allow: true, signals: { 'Bad Signal': {}, door: 'yes', window: {} } },
        '@scope:homebridge-x': { allow: true },
        '@scope/homebridge-x': { allow: true },
      },
    }))

    expect(result.status).toBe('ok')
    expect(result.config?.signalPlugins.map((entry) => entry.plugin)).toEqual(['homebridge-example', '@scope/homebridge-x'])
    expect(result.config?.signalPlugins[0]!.signals.map((entry) => entry.signal)).toEqual(['window'])
    expect(result.config?.heldSignals).toEqual({
      all: false, plugins: ['homebridge-list'], switches: { plugins: [], signals: ['homebridge-example/door'] },
    })
    expect(result.warnings).toEqual([
      'signals: Bad Name is not a package name; skipped',
      'signals: homebridge-pagerduty is not a package name; skipped',
      'signals: a:b:c is not a package name; skipped',
      'signals.homebridge-list is not an object; held until fixed (nothing is sent or removed)',
      'signals.homebridge-example: Bad Signal is not a signal name; skipped',
      'signals.homebridge-example.signals.door is not an object; it pages with the plugin\'s settings, and its switch is kept as it is until fixed',
      'signals: @scope/homebridge-x appears twice; the second entry is skipped',
    ])
  })

  it('holds every signal when the signals value is not an object', () => {
    const result = validateConfig(base({ signals: ['homebridge-example'] }))

    expect(result.status).toBe('ok')
    expect(result.config?.heldSignals).toEqual({ all: true, plugins: [], switches: { plugins: [], signals: [] } })
    expect(result.warnings).toEqual(['signals is not an object; every plugin\'s signals are held until fixed (nothing is sent or removed)'])
  })

  it('holds a plugin whose allow is not true or false, because whether it may page is unknown', () => {
    const result = validateConfig(base({ signals: { 'homebridge-example': { allow: 'true' } } }))

    expect(result.config?.signalPlugins).toEqual([])
    expect(result.config?.heldSignals.plugins).toEqual(['homebridge-example'])
    expect(result.warnings).toEqual(['signals.homebridge-example.allow is not true or false; held until fixed (nothing is sent or removed)'])
  })

  it('keeps paging a plugin whose signals list is not an object, and keeps its switches as they are', () => {
    const result = validateConfig(base({ signals: { 'homebridge-example': { allow: true, signals: [] as unknown as Record<string, unknown> } } }))

    expect(result.config?.signalPlugins).toEqual([{ plugin: 'homebridge-example', allow: true, signals: [] }])
    expect(result.config?.heldSignals.switches.plugins).toEqual(['homebridge-example'])
    expect(result.warnings).toEqual([
      'signals.homebridge-example.signals is not an object; its signals page with the plugin\'s settings, and their switches are kept as it is until fixed',
    ])
  })

  it('reads null as not set, so a tool that writes null changes nothing', () => {
    const result = validateConfig(base({
      signals: {
        'homebridge-example': { allow: true, signals: { door: { enabled: null, switch: null, bypassMaintenance: null } } },
        'homebridge-other': { allow: null, signals: null },
      },
    }))

    expect(result.warnings).toEqual([])
    expect(result.config?.heldSignals).toEqual({ all: false, plugins: [], switches: { plugins: [], signals: [] } })
    expect(result.config?.signalPlugins[0]!.signals[0]).toEqual(expect.objectContaining({ enabled: true, switch: false, bypassMaintenance: false }))
    expect(result.config?.signalPlugins[1]).toEqual({ plugin: 'homebridge-other', allow: false, signals: [] })
  })

  it('keeps paging a signal whose checkboxes are not true or false: the default, and its switch kept as it is', () => {
    const result = validateConfig(base({ signals: { 'homebridge-example': { allow: true, signals: { door: { switch: 'yes', enabled: 1, bypassMaintenance: 'no' } } } } }))

    expect(result.config?.signalPlugins[0]!.signals[0]).toEqual(expect.objectContaining({ signal: 'door', enabled: true, switch: false, bypassMaintenance: false }))
    expect(result.config?.heldSignals.switches.signals).toEqual(['homebridge-example/door'])
    expect(result.warnings).toEqual([
      'signals.homebridge-example.signals.door.switch is not true or false; the signal still pages, and its switch is kept as it is until fixed',
      'signals.homebridge-example.signals.door.enabled is not true or false; using true',
      'signals.homebridge-example.signals.door.bypassMaintenance is not true or false; using false',
    ])
  })

  it('reads every plugin and signal in config, however many, so none is dropped and none resolves', () => {
    const plugins: Record<string, SignalPluginConfig> = Object.fromEntries(Array.from({ length: 21 }, (_unused, index) => [`homebridge-p${index}`, { allow: true }]))
    const signals = Object.fromEntries(Array.from({ length: 51 }, (_unused, index) => [`s${index}`, { enabled: index !== 50 }]))
    plugins['homebridge-p0'] = { allow: true, signals }

    const result = validateConfig(base({ signals: plugins }))

    expect(result.config?.signalPlugins).toHaveLength(21)
    expect(result.config?.signalPlugins[0]!.signals).toHaveLength(51)
    expect(result.config?.signalPlugins[0]!.signals[50]).toEqual(expect.objectContaining({ signal: 's50', enabled: false }))
    expect(result.warnings).toEqual([])
  })
})

describe('validateConfig: alerts', () => {
  it('resolves an alert with defaults', () => {
    expect(ok(base()).alerts).toEqual([{
      id: 'leak',
      name: 'Leak',
      summary: 'Water detected',
      levels: [{ severity: 'critical', name: 'Leak Critical' }],
      resolveAfterMinutes: 0,
      bypassMaintenance: false,
    }])
  })

  it('names each switch with the prefix and its severity', () => {
    const config = ok(base({
      alerts: [{ id: 'freezer', name: 'Freezer', summary: 's', levels: [{ severity: 'warning' }, { severity: 'critical' }] }],
    }))

    expect(config.alerts[0].levels).toEqual([
      { severity: 'warning', name: 'Freezer Warning' },
      { severity: 'critical', name: 'Freezer Critical' },
    ])
  })

  it('makes alerts a fatal error when it is not a list', () => {
    expect(validateConfig(base({ alerts: {} })).errors).toEqual(['alerts must be a list'])
  })

  it('holds alerts beyond the limit, so the others keep paging and nothing is removed', () => {
    const many = Array.from({ length: 32 }, (_unused, index) => ({ id: `a${index}`, name: 'n', summary: 's', levels: [{ severity: 'info' }] }))
    const result = validateConfig(base({ alerts: many }))

    expect(result.status).toBe('ok')
    expect(result.config?.alerts).toHaveLength(30)
    expect(result.config?.heldAlertIds).toEqual(['a30', 'a31'])
    expect(result.warnings).toEqual([
      'at most 30 alerts page; a30 and a31 are held until the list is shorter (nothing is sent or removed)',
    ])
  })

  it('skips an entry with no usable id, and a non-object, and holds the alerts they may have been', () => {
    const result = validateConfig(base({ alerts: [{ id: 'Bad Id', name: 'x' }, 'leak', null] }))

    expect(result.config?.alerts).toEqual([])
    expect(result.config?.heldAlertIds).toEqual([])
    expect(result.config?.holdsUnlistedAlerts).toBe(true)
    expect(result.warnings).toHaveLength(4)
    expect(result.warnings.at(-1)).toBe('until the alerts entry above is fixed, every alert that is missing from the list is held, because the entry may be one of them (nothing is sent or removed)')
  })

  it('skips a duplicate id, keeping the first', () => {
    const result = validateConfig(base({
      alerts: [
        { id: 'leak', name: 'First', summary: 's', levels: [{ severity: 'critical' }] },
        { id: 'leak', name: 'Second', summary: 's', levels: [{ severity: 'critical' }] },
      ],
    }))

    expect(result.config?.alerts.map((entry) => entry.name)).toEqual(['First'])
    // The second entry may be another alert whose id was mistyped.
    expect(result.config?.holdsUnlistedAlerts).toBe(true)
    expect(result.warnings).toEqual([
      'alerts[1] repeats id leak; skipping the duplicate',
      expect.stringMatching(/^until the alerts entry above is fixed, /),
    ])
  })

  it.each<[string, Record<string, unknown>, string]>([
    ['a summary that is too long', { summary: 's'.repeat(1025) }, 'summary is longer than 1024 characters'],
    ['no levels', { levels: [] }, 'levels must list 1 to 4 entries'],
    ['too many levels', { levels: [{ severity: 'info' }, { severity: 'warning' }, { severity: 'error' }, { severity: 'critical' }, { severity: 'info' }] }, 'levels must list 1 to 4 entries'],
    ['a repeated severity', { levels: [{ severity: 'info' }, { severity: 'info' }] }, 'each level needs a distinct severity'],
    ['a bad severity', { levels: [{ severity: 'urgent' }] }, 'each level needs a distinct severity'],
    ['a non-object level', { levels: ['critical'] }, 'each level needs a distinct severity'],
    ['a bad timer', { resolveAfterMinutes: -1 }, 'resolveAfterMinutes must be a whole number from 0 to 10080'],
    ['a fractional timer', { resolveAfterMinutes: 1.5 }, 'resolveAfterMinutes must be a whole number'],
  ])('holds an alert with %s, keeping its accessories and state', (_name, patch, problem) => {
    const entry = { id: 'leak', name: 'Leak', summary: 'Water detected', levels: [{ severity: 'critical' }], ...patch }

    const result = validateConfig(base({ alerts: [entry] }))

    expect(result.status).toBe('ok')
    expect(result.config?.alerts).toEqual([])
    expect(result.config?.heldAlertIds).toEqual(['leak'])
    expect(result.warnings.join('\n')).toContain(problem)
    expect(result.warnings.join('\n')).toContain('alert leak is held until fixed')
  })

  it.each<[string, unknown, string, string]>([
    ['a missing name', undefined, 'leak', 'alert leak: name is missing; using leak'],
    ['a null name', null, 'leak', 'alert leak: name is missing; using leak'],
    ['a blank name', '   ', 'leak', 'alert leak: name is missing; using leak'],
    ['a name that is not text', 7, 'leak', 'alert leak: name is not text; using leak'],
    ['a name with a newline', 'Leak\nforged', 'Leak forged', 'alert leak: name Leak�forged contains control characters; using Leak forged'],
    ['a name of only control characters', '\u0007', 'leak', 'alert leak: name � contains control characters; using leak'],
    ['a name that is too long', 'n'.repeat(65), 'n'.repeat(64), `alert leak: name ${'n'.repeat(65)} is longer than 64 characters; using ${'n'.repeat(64)}`],
    ['a long name cut at a space', `${'a'.repeat(63)} bcd`, 'a'.repeat(63), `alert leak: name ${'a'.repeat(63)} bcd is longer than 64 characters; using ${'a'.repeat(63)}`],
    ['a long name cut at a character that takes two UTF-16 units', `${'n'.repeat(63)}\u{1D400}x`, 'n'.repeat(63), `alert leak: name ${'n'.repeat(63)}\u{1D400}x is longer than 64 characters; using ${'n'.repeat(63)}`],
    [
      'a long name with a newline',
      `Leak\n${'n'.repeat(64)}`,
      `Leak ${'n'.repeat(59)}`,
      `alert leak: name Leak�${'n'.repeat(64)} contains control characters and is longer than 64 characters; using Leak ${'n'.repeat(59)}`,
    ],
  ])('pages an alert with %s, using a name that works and a warning that names the alert', (_name, name, used, warning) => {
    const result = validateConfig(base({ alerts: [{ id: 'leak', name, summary: 'Water detected', levels: [{ severity: 'critical' }] }] }))

    expect(result.status).toBe('ok')
    expect(result.config?.heldAlertIds).toEqual([])
    expect(result.config?.alerts[0]?.name).toBe(used)
    expect(result.warnings).toEqual([warning])
    const switchName = result.config?.alerts[0]?.levels[0]?.name ?? ''
    expect(switchName.length).toBeLessThanOrEqual(64)
    expect(HOMEKIT_NAME_PATTERN.test(switchName)).toBe(true)
  })

  it('still holds an alert with another bad field when its name is also unusable', () => {
    const result = validateConfig(base({ alerts: [{ id: 'leak', summary: 'Water detected', levels: [] }] }))

    expect(result.config?.alerts).toEqual([])
    expect(result.config?.heldAlertIds).toEqual(['leak'])
    expect(result.warnings).toEqual([
      'alert leak: name is missing; using leak',
      'alert leak is held until fixed (nothing is sent or removed): levels must list 1 to 4 entries',
    ])
  })
})

describe('levelSwitchName', () => {
  it('appends the severity, shortening a long prefix to fit HomeKit', () => {
    expect(levelSwitchName('Leak', 'critical')).toBe('Leak Critical')

    const name = levelSwitchName('n'.repeat(64), 'warning')
    expect(name).toHaveLength(64)
    expect(name.endsWith('n Warning')).toBe(true)
    expect(HOMEKIT_NAME_PATTERN.test(name)).toBe(true)
  })

  it('never cuts a character that takes two UTF-16 units in half', () => {
    const name = levelSwitchName('\u{1D400}'.repeat(30), 'critical')

    expect(name.length).toBeLessThanOrEqual(64)
    expect(name).toBe(`${'\u{1D400}'.repeat(27)} Critical`)
    expect(HOMEKIT_NAME_PATTERN.test(name)).toBe(true)
  })

  it('cuts a long prefix back to a letter or digit, never leaving an ellipsis or a trailing space', () => {
    const name = levelSwitchName('Basement Sump Pump Water Level Above The Alarm Line Again', 'critical')

    expect(name).toBe('Basement Sump Pump Water Level Above The Alarm Line Aga Critical')
    expect(name.length).toBeLessThanOrEqual(64)
    expect(HOMEKIT_NAME_PATTERN.test(name)).toBe(true)
    expect(HOMEKIT_NAME_PATTERN.test(levelSwitchName(`${'a'.repeat(54)} b`, 'critical'))).toBe(true)
  })
})

describe('homeKitName', () => {
  it.each([
    ['Leak', 'Leak'],
    ["Kid's Room", "Kid's Room"],
    ['Sump (basement)', 'Sump basement'],
    ['Pump (B) 2', 'Pump (B) 2'],
    ['Pump (B 2', 'Pump (B 2'],
    ['Freezer  Two', 'Freezer  Two'],
    ['Fire\u{1F525}\u{1F525}  Alarm', 'Fire Alarm'],
    ['#1 Freezer', '1 Freezer'],
    ['Sump!', 'Sump'],
    ['Fire \u{1F525} Alarm', 'Fire Alarm'],
    ['  --Garage  Door--  ', 'Garage  Door'],
    ['\u{1F525}', ''],
  ])('makes %p into %p', (value, expected) => {
    expect(homeKitName(value)).toBe(expected)
    if (expected.length > 0) {
      expect(HOMEKIT_NAME_PATTERN.test(expected)).toBe(true)
    }
  })
})

describe('HomeKit names in config', () => {
  it('cleans an alert prefix HomeKit would refuse, with a warning, and never holds the alert for it', () => {
    const result = validateConfig(base({ alerts: [{ id: 'leak', name: '#1 Freezer!', summary: 'Water detected', levels: [{ severity: 'critical' }] }] }))

    expect(result.config?.alerts[0]?.name).toBe('1 Freezer!')
    expect(result.config?.alerts[0]?.levels[0]?.name).toBe('1 Freezer! Critical')
    expect(result.config?.heldAlertIds).toEqual([])
    expect(result.warnings).toContain('alert leak: name #1 Freezer! is not a valid HomeKit name; using 1 Freezer!')
  })

  it('keeps a prefix that is valid once the severity follows it', () => {
    const result = validateConfig(base({ alerts: [{ id: 'leak', name: 'Sump (basement)', summary: 'Water detected', levels: [{ severity: 'critical' }] }] }))

    expect(result.config?.alerts[0]?.levels[0]?.name).toBe('Sump (basement) Critical')
    expect(result.warnings).toEqual([])
  })

  it('falls back to the alert id when the prefix has no letters or digits', () => {
    const result = validateConfig(base({ alerts: [{ id: 'leak', name: '\u{1F525}\u{1F525}', summary: 'Water detected', levels: [{ severity: 'critical' }] }] }))

    expect(result.config?.alerts[0]?.levels[0]?.name).toBe('leak Critical')
  })

  it('cleans an optional accessory name, or uses the default when nothing is left', () => {
    const result = validateConfig(base({
      maintenance: { switch: true, name: 'Maintenance!' },
      options: { deliveryFaultSensorName: '***' },
    }))

    expect(result.config?.maintenance.name).toBe('Maintenance')
    expect(result.config?.options.deliveryFaultSensorName).toBe('PagerDuty Delivery')
    expect(result.warnings).toEqual(expect.arrayContaining([
      'maintenance.name Maintenance! is not a valid HomeKit name; using Maintenance',
      'options.deliveryFaultSensorName *** is not a valid HomeKit name; using PagerDuty Delivery',
    ]))
  })
})

describe('resolveDiagnosticsIntervalSec', () => {
  it.each<[unknown, number]>([
    [undefined, 0], [0, 0], [0.2, 0], [1, 30], [29, 30], [30, 30], [600, 600], ['120', 120], [99_999, 3_600],
  ])('maps %p to %p', (value, expected) => {
    expect(resolveDiagnosticsIntervalSec(value)).toBe(expected)
  })

  it('turns diagnostics off for an unusable value and says so', () => {
    const warnings: string[] = []

    expect(resolveDiagnosticsIntervalSec(-5, warnings)).toBe(0)
    expect(resolveDiagnosticsIntervalSec('often', warnings)).toBe(0)
    expect(warnings).toHaveLength(2)
  })
})

describe('resolveAccessories', () => {
  it('lists a switch per level, then maintenance, then delivery', () => {
    const config = resolvedConfig()

    expect(resolveAccessories(config)).toEqual([
      { kind: 'alert', name: 'Zone One Leak', alertId: 'leak', severity: 'critical' },
      { kind: 'maintenance', name: 'PagerDuty Maintenance' },
      { kind: 'delivery', name: 'PagerDuty Delivery' },
    ])
  })

  it('uses the configured names for the maintenance switch and delivery sensor', () => {
    const base = resolvedConfig()
    const config = resolvedConfig({
      maintenance: { ...base.maintenance, name: 'House Work' },
      options: { ...base.options, deliveryFaultSensorName: 'Paging Health' },
    })

    expect(resolveAccessories(config).slice(1)).toEqual([
      { kind: 'maintenance', name: 'House Work' },
      { kind: 'delivery', name: 'Paging Health' },
    ])
  })

  it('leaves out the optional accessories when they are off', () => {
    const base = resolvedConfig()
    const config = resolvedConfig({
      maintenance: { ...base.maintenance, switch: false },
      options: { ...base.options, deliveryFaultSensor: false },
    })

    expect(resolveAccessories(config).map((entry) => entry.kind)).toEqual(['alert'])
  })

  it('warns once about duplicate names', () => {
    const config = resolvedConfig()
    config.maintenance.switch = false
    config.alerts.push({ ...config.alerts[0], id: 'other' })
    const warnings: string[] = []

    resolveAccessories(config, warnings)

    expect(warnings).toEqual(['duplicate name: Zone One Leak (2)'])
  })

  it('adds a switch for each allowed, enabled signal that asks for one, before maintenance', () => {
    const config = resolvedConfig({
      signalPlugins: [
        allowedPlugin('homebridge-example', [
          signal({ signal: 'door', switch: true, switchName: 'Zone Two' }),
          signal({ signal: 'muted', switch: true, enabled: false }),
          signal({ signal: 'quiet' }),
        ]),
        { plugin: 'homebridge-off', allow: false, signals: [signal({ plugin: 'homebridge-off', signal: 'x', switch: true })] },
      ],
    })

    expect(resolveAccessories(config).filter((entry) => entry.kind === 'signal')).toEqual([
      { kind: 'signal', name: 'Zone Two', signal: { plugin: 'homebridge-example', signal: 'door' } },
    ])
    expect(resolveAccessories(config).map((entry) => entry.kind)).toEqual(['alert', 'signal', 'maintenance', 'delivery'])
  })

  it('caps signal switches and says how many were skipped', () => {
    const signals = Array.from({ length: 22 }, (_unused, index) => signal({ signal: `s${index}`, switch: true, switchName: `S${index}` }))
    const warnings: string[] = []

    const accessories = resolveAccessories(resolvedConfig({ signalPlugins: [allowedPlugin('homebridge-example', signals)] }), warnings)

    expect(accessories.filter((entry) => entry.kind === 'signal')).toHaveLength(20)
    expect(warnings).toEqual([
      'at most 20 signal switches are created; skipped homebridge-example/s20, homebridge-example/s21. '
      + 'A switch that one of them already had is kept, showing No Response, until fewer are checked, and its signal follows the plugin',
    ])
  })

  it('names at most five skipped signal switches', () => {
    const signals = Array.from({ length: 27 }, (_unused, index) => signal({ signal: `s${index}`, switch: true }))
    const warnings: string[] = []

    resolveAccessories(resolvedConfig({ signalPlugins: [allowedPlugin('homebridge-example', signals)] }), warnings)

    expect(warnings[0]).toMatch(/skipped homebridge-example\/s20, .*homebridge-example\/s24 and 2 more\. /)
  })
})

describe('validateConfig: null counts as not set', () => {
  it('reads a null number, region or name as its default, without holding anything or warning', () => {
    const result = validateConfig(base({
      region: null,
      maintenance: { switch: true, name: null, maxMinutes: null },
      options: { diagnosticsInterval: null, deliveryFaultSensorName: null },
      alerts: [{ id: 'leak', name: 'Leak', summary: 'Water detected', levels: [{ severity: 'critical' }], resolveAfterMinutes: null, bypassMaintenance: null }],
    }))

    expect(result.status).toBe('ok')
    expect(result.warnings).toEqual([])
    expect(result.config?.heldAlertIds).toEqual([])
    expect(result.config?.alerts[0]).toEqual(expect.objectContaining({ id: 'leak', resolveAfterMinutes: 0, bypassMaintenance: false }))
    expect(result.config?.region).toBe('us')
    expect(result.config?.maintenance).toEqual({ switch: true, name: 'PagerDuty Maintenance', maxMinutes: 240 })
    expect(result.config?.options.diagnosticsInterval).toBe(0)
  })

  it('reads null alerts as no alerts, rather than an unusable config', () => {
    const result = validateConfig(base({ alerts: null }))

    expect(result.status).toBe('ok')
    expect(result.config?.alerts).toEqual([])
  })
})
