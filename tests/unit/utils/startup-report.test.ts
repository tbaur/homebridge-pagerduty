/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 */

import { formatStartupReport, resolveAccessories } from '../../../src/utils'
import type { CatalogEntry, ResolvedAccessory, ResolvedConfig } from '../../../src/types'
import { alert, allowedPlugin, leveledAlert, resolvedConfig, signal } from '../../helpers/config'
import { FAKE_ROUTING_KEY } from '../../helpers/secrets'

/** `created` lists accessory names; `renamed` maps a current name to its old one. */
function report(
  config: ResolvedConfig,
  history: { created?: string[]; renamed?: Record<string, string> } = {},
): string[] {
  const accessories = resolveAccessories(config)
  const created = new Set<ResolvedAccessory>()
  const renamed = new Map<ResolvedAccessory, string>()
  for (const accessory of accessories) {
    if (history.created?.includes(accessory.name) === true) {
      created.add(accessory)
    }
    const oldName = history.renamed?.[accessory.name]
    if (oldName !== undefined) {
      renamed.set(accessory, oldName)
    }
  }
  return formatStartupReport({ config, accessories, pluginVersion: '1.2.3', changes: { created, renamed } })
}

describe('formatStartupReport', () => {
  it('reports the platform, one line per alert, and the optional accessories', () => {
    const base = resolvedConfig()
    const config = resolvedConfig({
      region: 'eu',
      source: 'cabin',
      signalPlugins: [allowedPlugin('homebridge-example'), allowedPlugin('homebridge-other')],
      alerts: [
        alert({ bypassMaintenance: true }),
        leveledAlert('freezer', ['warning', 'critical']),
        alert({
          id: 'sump',
          name: 'Sump',
          summary: 'Sump level high',
          levels: [{ severity: 'error', name: 'Sump' }],
          resolveAfterMinutes: 60,
        }),
      ],
      heldAlertIds: ['garage-door'],
      maintenance: { ...base.maintenance, name: 'House Work', maxMinutes: 120 },
      options: { ...base.options, deliveryFaultSensorName: 'Paging Health' },
    })

    expect(report(config)).toEqual([
      'Starting v1.2.3: region EU, source cabin, plugins allowed 2',
      'Alert switch: leak (critical)',
      'Alert switch: freezer (warning, critical)',
      'Alert switch: sump (error)',
      'Alert switch: garage-door held, as the warning above says; its switches show No Response',
      'Maintenance switch: House Work; turns off after 120 min',
      'Delivery sensor: Paging Health',
    ])
  })

  it('says when alerts missing from the list and the maintenance switch are held', () => {
    const base = resolvedConfig()
    const lines = report(resolvedConfig({ holdsUnlistedAlerts: true, heldMaintenance: true, maintenance: { ...base.maintenance, switch: false } }))

    expect(lines).toEqual([
      expect.stringMatching(/^Starting v/),
      'Alert switch: leak (critical)',
      'Alerts missing from the list are held until the alerts entry is fixed; their switches show No Response',
      'Maintenance switch held until its setting is fixed; it shows No Response',
      'Delivery sensor: PagerDuty Delivery',
    ])
  })

  it('marks new accessories and a dry run', () => {
    const base = resolvedConfig()
    const config = resolvedConfig({ options: { ...base.options, dryRun: true } })

    const lines = report(config, { created: ['Zone One Leak', 'PagerDuty Maintenance', 'PagerDuty Delivery'] })

    expect(lines).toEqual([
      'Starting v1.2.3 (dry run: nothing is sent): region US, source homebridge',
      'Alert switch: leak (critical; new)',
      'Maintenance switch: PagerDuty Maintenance (new); turns off after 240 min',
      'Delivery sensor: PagerDuty Delivery (new)',
    ])
  })

  it('names the new switches when only some of an alert\'s levels are new', () => {
    const config = resolvedConfig({ alerts: [leveledAlert('freezer', ['warning', 'critical'])] })

    expect(report(config, { created: ['Freezer critical'] })[1])
      .toBe('Alert switch: freezer (warning, critical; new Freezer critical)')
  })

  it('reports renamed accessories with their old names', () => {
    const base = resolvedConfig()
    const config = resolvedConfig({
      alerts: [alert(), leveledAlert('freezer', ['warning', 'critical'])],
      maintenance: { ...base.maintenance, name: 'House Work' },
      options: { ...base.options, deliveryFaultSensorName: 'Paging Health' },
    })

    const lines = report(config, {
      renamed: {
        'Freezer warning': 'Freezer Warm',
        'Freezer critical': 'Freezer Hot',
        'House Work': 'PagerDuty Maintenance',
        'Paging Health': 'PagerDuty Delivery',
      },
    })

    expect(lines.slice(1)).toEqual([
      'Alert switch: leak (critical)',
      'Alert switch: freezer (warning, critical; renamed Freezer Warm to Freezer warning, Freezer Hot to Freezer critical)',
      'Maintenance switch: House Work (renamed from PagerDuty Maintenance); turns off after 240 min',
      'Delivery sensor: Paging Health (renamed from PagerDuty Delivery)',
    ])
  })

  function withCatalog(config: ResolvedConfig, catalog?: CatalogEntry[]): string[] {
    return formatStartupReport({
      config,
      accessories: resolveAccessories(config),
      pluginVersion: '1.2.3',
      changes: { created: new Set(), renamed: new Map() },
      catalog,
    })
  }

  function written(plugin: string, names: string[]): CatalogEntry[] {
    return names.map((name) => ({ plugin, signal: name, summary: 'Text', severity: 'warning' as const }))
  }

  it('lists what each plugin writes, which plugins may not page, and which signals are muted', () => {
    const config = resolvedConfig({
      signalPlugins: [
        allowedPlugin('homebridge-example', [signal({ signal: 'flood', enabled: false })]),
        allowedPlugin('homebridge-quiet'),
        { plugin: 'homebridge-off', allow: false, signals: [] },
      ],
    })
    const catalog = [...written('homebridge-example', ['flood', 'sump-high']), ...written('homebridge-stranger', ['x'])]

    const lines = withCatalog(config, catalog)

    expect(lines.filter((line) => line.startsWith('Signals from'))).toEqual([
      'Signals from homebridge-example: flood, sump-high; muted: flood',
      'Signals from homebridge-quiet: none written yet',
      'Signals from homebridge-stranger: x; not allowed, so nothing is paged',
    ])
    expect(lines.indexOf('Signals from homebridge-example: flood, sump-high; muted: flood'))
      .toBeLessThan(lines.findIndex((line) => line.startsWith('Maintenance switch:')))
  })

  it('reports held signal settings instead of what the plugin writes', () => {
    const config = resolvedConfig({
      signalPlugins: [allowedPlugin('homebridge-example')],
      heldSignals: { all: false, plugins: ['homebridge-stranger'], switches: { plugins: ['homebridge-other'], signals: ['homebridge-example/flood'] } },
    })
    const catalog = [...written('homebridge-example', ['flood']), ...written('homebridge-stranger', ['x'])]

    expect(withCatalog(config, catalog).filter((line) => line.startsWith('Signal'))).toEqual([
      'Signals from homebridge-stranger held until its entry is fixed; nothing is sent or removed for it',
      'Signal switches of homebridge-other kept as they are until its signals entry is fixed; its signals still page',
      'Signal switch of homebridge-example/flood kept as it is until its entry is fixed; the signal still pages',
      'Signals from homebridge-example: flood',
    ])
    expect(withCatalog(resolvedConfig({ heldSignals: { all: true, plugins: [], switches: { plugins: [], signals: [] } } }), catalog).filter((line) => line.includes('ignals')))
      .toEqual(['Plugin Signals held until the signals setting is fixed; nothing is sent or removed for any plugin'])
  })

  it('reports each signal switch with the signal it follows', () => {
    const config = resolvedConfig({
      signalPlugins: [allowedPlugin('homebridge-example', [signal({ signal: 'door', switch: true, switchName: 'Zone Two' })])],
    })
    const accessories = resolveAccessories(config)
    const door = accessories.find((accessory) => accessory.kind === 'signal')!

    const lines = formatStartupReport({
      config,
      accessories,
      pluginVersion: '1.2.3',
      changes: { created: new Set([door]), renamed: new Map() },
    })

    expect(lines).toContain('Signal switch: Zone Two (new) for homebridge-example/door')
  })

  it('caps a long signal list and leaves signal lines out when the store was not read', () => {
    const config = resolvedConfig({ signalPlugins: [allowedPlugin('homebridge-example')] })
    const names = Array.from({ length: 23 }, (_, index) => `s${String(index).padStart(2, '0')}`)

    const line = withCatalog(config, written('homebridge-example', names)).find((entry) => entry.startsWith('Signals from'))
    expect(line).toBe(`Signals from homebridge-example: ${names.slice(0, 20).join(', ')} and 3 more`)
    expect(withCatalog(config).some((entry) => entry.startsWith('Signals from'))).toBe(false)
  })

  it('leaves out accessories that are turned off', () => {
    const base = resolvedConfig()
    const config = resolvedConfig({
      maintenance: { ...base.maintenance, switch: false },
      options: { ...base.options, deliveryFaultSensor: false },
    })

    expect(report(config)).toEqual([
      'Starting v1.2.3: region US, source homebridge',
      'Alert switch: leak (critical)',
    ])
  })

  it('logs the alert id and severity, not the PagerDuty message or the routing key', () => {
    const base = resolvedConfig()
    const config = resolvedConfig({
      alerts: [alert({ summary: `Check ${FAKE_ROUTING_KEY} now` })],
      maintenance: { ...base.maintenance, name: 'Odd\u0007Name' },
    })

    const text = report(config).join('\n')

    expect(text).toContain('Alert switch: leak (critical)')
    expect(text).not.toContain(FAKE_ROUTING_KEY)
    expect(text).not.toContain('Check')
    expect(text).toContain('Maintenance switch: Odd\uFFFDName;')
  })
})
