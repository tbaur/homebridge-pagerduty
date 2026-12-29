/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Every change to persisted state, called directly with an explicit time.
 */

import { emptyState, isSignalSwitchOn } from '../../../src/state/model'
import {
  addWaitedTime,
  applyKeyChange,
  applyLevelWrite,
  applyMaintenance,
  applyRows,
  cancelDisabledResolveTimers,
  clearUnwrittenRows,
  expireResolveTimers,
  isAnyLevelOn,
  applySignalSwitchWrite,
  markSwitchesRead,
  nextDeadline,
  pluginsWithUnwrittenRows,
  pruneLevels,
  pruneSignals,
  shiftDeadlines,
} from '../../../src/state/mutations'
import type { ResolvedAlert, SignalRow } from '../../../src/types'
import { alert, leveledAlert } from '../../helpers/config'

const MINUTE = 60_000

describe('applyLevelWrite', () => {
  it('turns a level on and off, recording when', () => {
    const state = emptyState()

    expect(applyLevelWrite(state, alert(), { severity: 'critical', on: true, at: 10 })).toBe(true)
    expect(state.levels['leak:critical']).toEqual({ on: true, changedAt: 10 })
    expect(applyLevelWrite(state, alert(), { severity: 'critical', on: false, at: 20 })).toBe(true)
    expect(state.levels['leak:critical']).toEqual({ on: false, changedAt: 20 })
  })

  it('changes nothing for a repeated On without a timer', () => {
    const state = emptyState()
    applyLevelWrite(state, alert(), { severity: 'critical', on: true, at: 10 })

    expect(applyLevelWrite(state, alert(), { severity: 'critical', on: true, at: 20 })).toBe(false)
    expect(state.levels['leak:critical'].changedAt).toBe(10)
  })

  it('restarts the resolve timer on a repeated On', () => {
    const timed = alert({ resolveAfterMinutes: 30 })
    const state = emptyState()
    applyLevelWrite(state, timed, { severity: 'critical', on: true, at: 0 })

    expect(applyLevelWrite(state, timed, { severity: 'critical', on: true, at: 10 * MINUTE })).toBe(true)
    expect(state.alerts.leak.resolveAt).toBe(40 * MINUTE)
  })

  it('cancels the timer when the last level goes off, not before', () => {
    const timed: ResolvedAlert = { ...leveledAlert('freezer', ['warning', 'critical']), resolveAfterMinutes: 30 }
    const state = emptyState()
    applyLevelWrite(state, timed, { severity: 'warning', on: true, at: 0 })
    applyLevelWrite(state, timed, { severity: 'critical', on: true, at: 0 })

    applyLevelWrite(state, timed, { severity: 'warning', on: false, at: 1 })
    expect(state.alerts.freezer.resolveAt).toBe(30 * MINUTE)
    expect(isAnyLevelOn(state, timed)).toBe(true)

    applyLevelWrite(state, timed, { severity: 'critical', on: false, at: 2 })
    expect(state.alerts.freezer.resolveAt).toBeNull()
  })
})

describe('expireResolveTimers', () => {
  it('turns every level off once the deadline has passed, including one missed while down', () => {
    const timed: ResolvedAlert = { ...leveledAlert('freezer', ['warning', 'critical']), resolveAfterMinutes: 5 }
    const state = emptyState()
    applyLevelWrite(state, timed, { severity: 'warning', on: true, at: 0 })
    applyLevelWrite(state, timed, { severity: 'critical', on: true, at: 0 })

    expect(expireResolveTimers(state, [timed], 5 * MINUTE - 1)).toEqual([])
    expect(expireResolveTimers(state, [timed], 60 * MINUTE)).toEqual([timed])
    expect(isAnyLevelOn(state, timed)).toBe(false)
    expect(state.alerts.freezer.resolveAt).toBeNull()
  })
})

describe('applyMaintenance', () => {
  it('opens a window that ends after maxMinutes', () => {
    const state = emptyState()

    expect(applyMaintenance(state, { on: true, at: 0, maxMinutes: 15 })).toBe(true)
    expect(state.maintenance).toEqual({ on: true, since: 0, until: 15 * MINUTE })
  })

  it('does not extend the window on a repeated On', () => {
    const state = emptyState()
    applyMaintenance(state, { on: true, at: 0, maxMinutes: 15 })

    expect(applyMaintenance(state, { on: true, at: 10 * MINUTE, maxMinutes: 15 })).toBe(false)
    expect(state.maintenance.until).toBe(15 * MINUTE)
  })

  it('clears the window when turned off', () => {
    const state = emptyState()
    applyMaintenance(state, { on: true, at: 0, maxMinutes: 15 })
    applyMaintenance(state, { on: false, at: 1, maxMinutes: 15 })

    expect(state.maintenance).toEqual({ on: false, since: null, until: null })
  })
})

describe('cancelDisabledResolveTimers', () => {
  it('clears an armed timer when the alert is set to never resolve, and leaves the switch on', () => {
    const state = emptyState()
    applyLevelWrite(state, alert({ resolveAfterMinutes: 30 }), { severity: 'critical', on: true, at: 0 })

    expect(cancelDisabledResolveTimers(state, [alert()])).toEqual([alert()])
    expect(state.alerts.leak.resolveAt).toBeNull()
    expect(state.levels['leak:critical'].on).toBe(true)
    expect(cancelDisabledResolveTimers(state, [alert()])).toEqual([])
  })

  it('leaves a timer whose alert still has one', () => {
    const timed = alert({ resolveAfterMinutes: 30 })
    const state = emptyState()
    applyLevelWrite(state, timed, { severity: 'critical', on: true, at: 0 })

    expect(cancelDisabledResolveTimers(state, [timed])).toEqual([])
    expect(state.alerts.leak.resolveAt).toBe(30 * MINUTE)
  })
})

describe('nextDeadline', () => {
  it('is the soonest of the resolve timers and the maintenance end', () => {
    const state = emptyState()
    expect(nextDeadline(state, [alert()])).toBeUndefined()

    state.alerts.leak = { resolveAt: 500 }
    state.maintenance = { on: true, since: 0, until: 300 }

    expect(nextDeadline(state, [alert()])).toBe(300)
  })
})

describe('shiftDeadlines', () => {
  it('moves only the deadlines set since the host booted', () => {
    const state = emptyState()
    state.alerts = { leak: { resolveAt: 100 }, smoke: { resolveAt: 200 }, freezer: { resolveAt: null } }
    state.maintenance = { on: true, since: 1, until: 300 }

    expect(shiftDeadlines(state, { alerts: new Set(['leak', 'freezer', 'gone']), maintenance: false }, 50)).toBe(true)
    expect(state.alerts).toEqual({ leak: { resolveAt: 150 }, smoke: { resolveAt: 200 }, freezer: { resolveAt: null } })
    expect(state.maintenance.until).toBe(300)

    expect(shiftDeadlines(state, { alerts: new Set(), maintenance: true }, -50)).toBe(true)
    expect(state.maintenance.until).toBe(250)
    expect(shiftDeadlines(state, { alerts: new Set(['freezer']), maintenance: false }, 50)).toBe(false)
  })
})

describe('applyRows', () => {
  const ALLOWED = ['homebridge-example']
  const NO_SWITCHES = new Set<string>()

  function row(overrides: Partial<SignalRow> = {}): SignalRow {
    return {
      plugin: 'homebridge-example',
      signal: 'door',
      active: true,
      severity: 'warning',
      summary: 'Door open',
      updatedAt: 100,
      ...overrides,
    }
  }

  it('records a new row as a change, timed by updated_at', () => {
    const state = emptyState()

    const result = applyRows(state, { rows: [row()], complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now: 1_000 })

    expect(result).toEqual({ changed: ['homebridge-example/door'], dirty: true, timeOutOfRange: [] })
    expect(state.rowsSeen['homebridge-example/door']).toEqual({ active: true, severity: 'warning', summary: 'Door open', changedAt: 100 })
  })

  it('ignores a row from a plugin that is not allowed, even if the read returned one', () => {
    const state = emptyState()

    expect(applyRows(state, { rows: [row({ plugin: 'homebridge-other' })], complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now: 1_000 }))
      .toEqual({ changed: [], dirty: false, timeOutOfRange: [] })
    expect(state.rowsSeen).toEqual({})
  })

  it('uses the clock instead of an updated_at from the future', () => {
    const state = emptyState()

    const result = applyRows(state, { rows: [row({ updatedAt: 5_000 })], complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now: 1_000 })

    expect(state.rowsSeen['homebridge-example/door'].changedAt).toBe(1_000)
    expect(result.timeOutOfRange).toEqual([])
  })

  it('reports an updated_at far in the future, such as nanoseconds, and uses the clock', () => {
    const state = emptyState()
    const now = 1_800_000_000_000

    const result = applyRows(state, { rows: [row({ updatedAt: now * 1e6 })], complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now })

    expect(state.rowsSeen['homebridge-example/door'].changedAt).toBe(now)
    expect(result.timeOutOfRange).toEqual(['homebridge-example/door'])
  })

  it('uses the clock instead of an updated_at in seconds, and reports it', () => {
    const state = emptyState()
    const now = 1_800_000_000_000

    const result = applyRows(state, { rows: [row({ updatedAt: now / 1_000 })], complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now })

    expect(state.rowsSeen['homebridge-example/door'].changedAt).toBe(now)
    expect(result.timeOutOfRange).toEqual(['homebridge-example/door'])
  })

  it('lets a writer that stores seconds still set a switch a person flipped earlier', () => {
    const switches = new Set(['homebridge-example/door'])
    const state = emptyState()
    let now = 1_800_000_000_000
    const seconds = (active: boolean): SignalRow => row({ active, updatedAt: Math.floor(now / 1_000) })
    applyRows(state, { rows: [seconds(false)], complete: true, allowed: ALLOWED, switches, now })
    now += 60_000
    applySignalSwitchWrite(state, 'homebridge-example/door', { on: true, at: now })
    now += 60_000
    applySignalSwitchWrite(state, 'homebridge-example/door', { on: false, at: now })
    now += 3_600_000

    applyRows(state, { rows: [seconds(true)], complete: true, allowed: ALLOWED, switches, now })

    expect(isSignalSwitchOn(state, 'homebridge-example/door')).toBe(true)
  })

  it('treats a summary-only change as dirty but not as a change', () => {
    const state = emptyState()
    applyRows(state, { rows: [row()], complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now: 1_000 })

    const result = applyRows(state, { rows: [row({ summary: 'Still open', updatedAt: 200 })], complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now: 2_000 })

    expect(result).toEqual({ changed: [], dirty: true, timeOutOfRange: [] })
    expect(state.rowsSeen['homebridge-example/door'].summary).toBe('Still open')
  })

  it('treats an updated_at change alone as nothing', () => {
    const state = emptyState()
    applyRows(state, { rows: [row()], complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now: 1_000 })

    expect(applyRows(state, { rows: [row({ updatedAt: 900 })], complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now: 2_000 }))
      .toEqual({ changed: [], dirty: false, timeOutOfRange: [] })
  })

  it('clears a row that has gone, but only after a complete read', () => {
    const state = emptyState()
    applyRows(state, { rows: [row()], complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now: 1_000 })

    expect(applyRows(state, { rows: [], complete: false, allowed: ALLOWED, switches: NO_SWITCHES, now: 2_000 }).changed).toEqual([])
    expect(state.rowsSeen['homebridge-example/door'].active).toBe(true)

    expect(applyRows(state, { rows: [], complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now: 3_000 }).changed)
      .toEqual(['homebridge-example/door'])
    expect(state.rowsSeen['homebridge-example/door']).toEqual(expect.objectContaining({ active: false, changedAt: 3_000 }))
  })

  it('keeps a row that is missing from a new store file until its plugin writes it there', () => {
    const state = emptyState()
    const read = (rows: SignalRow[], now: number, isNewStore = false) => applyRows(state, { rows, complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now, isNewStore })
    read([row(), row({ signal: 'window', active: false })], 1_000)

    expect(read([], 2_000, true)).toEqual(expect.objectContaining({ changed: [], dirty: true }))
    expect(state.rowsSeen['homebridge-example/door']).toEqual(expect.objectContaining({ active: true, unwritten: true }))
    expect(state.rowsSeen['homebridge-example/window'].unwritten).toBeUndefined()
    expect(read([], 3_000)).toEqual(expect.objectContaining({ changed: [], dirty: false }))

    expect(read([row()], 4_000)).toEqual(expect.objectContaining({ changed: [], dirty: true }))
    expect(state.rowsSeen['homebridge-example/door'].unwritten).toBeUndefined()
    expect(read([], 5_000).changed).toEqual(['homebridge-example/door'])
  })

  it('marks no row as missing from a new store file that was only partly read', () => {
    const state = emptyState()
    applyRows(state, { rows: [row()], complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now: 1_000 })

    expect(applyRows(state, { rows: [], complete: false, allowed: ALLOWED, switches: NO_SWITCHES, now: 2_000, isNewStore: true }))
      .toEqual({ changed: [], dirty: false, timeOutOfRange: [] })
    expect(state.rowsSeen['homebridge-example/door']).toEqual({ active: true, severity: 'warning', summary: 'Door open', changedAt: 100 })
  })

  it('keeps the active row of a held plugin when the store file is lost, until the plugin can be read again', () => {
    const state = emptyState()
    const read = (rows: SignalRow[], allowed: string[], isNewStore: boolean) => applyRows(state, { rows, complete: true, allowed, switches: NO_SWITCHES, now: 2_000, isNewStore })
    read([row()], ALLOWED, false)

    expect(read([], [], true).changed).toEqual([])
    expect(read([], ALLOWED, false).changed).toEqual([])
    expect(state.rowsSeen['homebridge-example/door'].active).toBe(true)

    read([row()], ALLOWED, false)
    expect(state.rowsSeen['homebridge-example/door']).toEqual({ active: true, severity: 'warning', summary: 'Door open', changedAt: 100 })
  })

  it('adds up how long a lost row was waited for, across another lost file, and starts over once it was written', () => {
    const state = emptyState()
    const read = (rows: SignalRow[], isNewStore: boolean) => applyRows(state, { rows, complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now: 2_000, isNewStore })
    const door = row()
    const window = row({ signal: 'window' })
    read([door, window], false)
    read([window], true)
    addWaitedTime(state, 'homebridge-example', 300)
    addWaitedTime(state, 'homebridge-other', 9_000)
    read([window], true)
    expect(pluginsWithUnwrittenRows(state)).toEqual(new Map([['homebridge-example', 300]]))

    // The window was lost only now, so its plugin gets the full time for it.
    read([], true)
    addWaitedTime(state, 'homebridge-example', 50)
    expect(state.rowsSeen['homebridge-example/door'].waitedMs).toBe(350)
    expect(pluginsWithUnwrittenRows(state)).toEqual(new Map([['homebridge-example', 50]]))

    read([door, window], false)
    expect(pluginsWithUnwrittenRows(state)).toEqual(new Map())
    expect(state.rowsSeen['homebridge-example/door'].waitedMs).toBeUndefined()
  })

  it('clears the rows a plugin never wrote to the new store file, with their switches, and no others', () => {
    const switches = new Set(['homebridge-example/door'])
    const state = emptyState()
    applyRows(state, { rows: [row(), row({ signal: 'window' })], complete: true, allowed: ALLOWED, switches, now: 1_000 })
    applyRows(state, { rows: [row({ signal: 'window' })], complete: true, allowed: ALLOWED, switches, now: 2_000, isNewStore: true })

    expect(clearUnwrittenRows(state, 'homebridge-other', { switches, now: 3_000 })).toEqual([])
    expect(clearUnwrittenRows(state, 'homebridge-example', { switches, now: 3_000 })).toEqual(['homebridge-example/door'])
    expect(state.rowsSeen['homebridge-example/door']).toEqual({ active: false, severity: 'warning', summary: 'Door open', changedAt: 3_000 })
    expect(state.rowsSeen['homebridge-example/window'].active).toBe(true)
    expect(state.switches['homebridge-example/door']).toEqual({ on: false, changedAt: 3_000 })
  })

  it.each([true, false])('turns off a switch that a person set since the row changed (%s) when it stops waiting for a lost row', (on) => {
    const key = 'homebridge-example/door'
    const switches = new Set([key])
    const state = emptyState()
    applyRows(state, { rows: [row()], complete: true, allowed: ALLOWED, switches, now: 1_000 })
    applyRows(state, { rows: [], complete: true, allowed: ALLOWED, switches, now: 2_000, isNewStore: true })
    applySignalSwitchWrite(state, key, { on: false, at: 2_100 })
    if (on) {
      applySignalSwitchWrite(state, key, { on: true, at: 2_200 })
    }
    markSwitchesRead(state)

    expect(clearUnwrittenRows(state, 'homebridge-example', { switches, now: 3_000 })).toEqual([key])
    expect(state.rowsSeen[key].active).toBe(false)
    expect(isSignalSwitchOn(state, key)).toBe(false)
  })

  it('ignores a cleared row of an older copy of the store file, until its plugin writes it', () => {
    const key = 'homebridge-example/door'
    const switches = new Set([key])
    const state = emptyState()
    const read = (rows: SignalRow[], now: number, isNewStore = false) => applyRows(state, { rows, complete: true, allowed: ALLOWED, switches, now, isNewStore })
    read([row({ active: true, updatedAt: 500 })], 1_000)
    state.signalStore = { ino: 2, bornAt: 2, since: 2_000 }

    const old = row({ active: false, updatedAt: 400 })
    expect(read([old], 2_000, true).changed).toEqual([])
    expect(read([old], 3_000).changed).toEqual([])
    expect(state.rowsSeen[key]).toEqual(expect.objectContaining({ active: true, severity: 'warning', unwritten: true }))
    expect(isSignalSwitchOn(state, key)).toBe(true)

    // Not even once the wait for its plugin is over.
    clearUnwrittenRows(state, 'homebridge-example', { switches, now: 4_000 })
    expect(read([old], 5_000).changed).toEqual([])
    expect(isSignalSwitchOn(state, key)).toBe(false)

    expect(read([row({ active: true, updatedAt: 6_000 })], 6_000).changed).toEqual([key])
    expect(isSignalSwitchOn(state, key)).toBe(true)
  })

  it('keeps the severity and text it read last when an older copy of the store file has the row active too', () => {
    const key = 'homebridge-example/door'
    const switches = new Set([key])
    const state = emptyState()
    const read = (rows: SignalRow[], now: number, isNewStore = false) => applyRows(state, { rows, complete: true, allowed: ALLOWED, switches, now, isNewStore })
    read([row({ updatedAt: 500 })], 1_000)
    applySignalSwitchWrite(state, key, { on: false, at: 1_100 })
    markSwitchesRead(state)
    state.signalStore = { ino: 2, bornAt: 2, since: 2_000 }

    expect(read([row({ severity: 'critical', summary: 'Old text', updatedAt: 400 })], 2_000, true)).toEqual({ changed: [], dirty: false, timeOutOfRange: [] })
    // It is active in the file, so there is no wait that ends it.
    expect(state.rowsSeen[key]).toEqual({ active: true, severity: 'warning', summary: 'Door open', changedAt: 500 })
    expect(isSignalSwitchOn(state, key)).toBe(false)
    expect(read([], 3_000).changed).toEqual([key])
  })

  it('follows a row of a new store file that only a wrong clock dates before the last change', () => {
    const key = 'homebridge-example/door'
    const state = emptyState()
    const read = (active: boolean, now: number) => applyRows(state, { rows: [row({ active, updatedAt: now - 1 })], complete: true, allowed: ALLOWED, switches: NO_SWITCHES, now })
    read(false, 9_000)
    state.signalStore = { ino: 2, bornAt: 2, since: 2_000 }

    expect(read(true, 2_000).changed).toEqual([key])
  })

  it('sets a signal switch from the row, in both directions, and leaves signals without one alone', () => {
    const switches = new Set(['homebridge-example/door'])
    const state = emptyState()

    applyRows(state, { rows: [row(), row({ signal: 'window' })], complete: true, allowed: ALLOWED, switches, now: 1_000 })
    expect(state.switches).toEqual({ 'homebridge-example/door': { on: true, changedAt: 100 } })

    applyRows(state, { rows: [], complete: true, allowed: ALLOWED, switches, now: 2_000 })
    expect(state.switches['homebridge-example/door']).toEqual({ on: false, changedAt: 2_000 })
  })

  it('lets a row change override a switch a person set', () => {
    const switches = new Set(['homebridge-example/door'])
    const state = emptyState()
    applyRows(state, { rows: [row()], complete: true, allowed: ALLOWED, switches, now: 1_000 })
    applySignalSwitchWrite(state, 'homebridge-example/door', { on: false, at: 1_500 })

    applyRows(state, { rows: [row({ severity: 'critical', updatedAt: 1_800 })], complete: true, allowed: ALLOWED, switches, now: 2_000 })

    expect(isSignalSwitchOn(state, 'homebridge-example/door')).toBe(true)
  })

  it('keeps a person\'s later switch write when an older row change is read after it', () => {
    const switches = new Set(['homebridge-example/door'])
    const state = emptyState()
    applyRows(state, { rows: [row()], complete: true, allowed: ALLOWED, switches, now: 1_000 })
    applySignalSwitchWrite(state, 'homebridge-example/door', { on: false, at: 1_500 })

    const result = applyRows(state, { rows: [row({ severity: 'critical', updatedAt: 1_200 })], complete: true, allowed: ALLOWED, switches, now: 2_000 })

    expect(result.changed).toEqual(['homebridge-example/door'])
    expect(state.rowsSeen['homebridge-example/door'].severity).toBe('critical')
    expect(state.switches['homebridge-example/door']).toEqual({ on: false, changedAt: 1_500, unread: true })
  })

  it('follows a row change when the clock is behind a switch that a person set since the last read', () => {
    const key = 'homebridge-example/door'
    const switches = new Set([key])
    const state = emptyState()
    applyRows(state, { rows: [row({ updatedAt: 8_000 })], complete: true, allowed: ALLOWED, switches, now: 8_000 })
    applySignalSwitchWrite(state, key, { on: false, at: 8_100 })
    applySignalSwitchWrite(state, key, { on: true, at: 8_200 })

    applyRows(state, { rows: [row({ active: false, updatedAt: 500 })], complete: true, allowed: ALLOWED, switches, now: 600 })

    expect(isSignalSwitchOn(state, key)).toBe(false)
  })

  it.each([['the row', false], ['a person, before the last read', true]])(
    'follows a new row change that a wrong clock dates before the switch was set by %s', (_name, byHand) => {
      const key = 'homebridge-example/door'
      const switches = new Set([key])
      const state = emptyState()
      const read = (active: boolean, updatedAt: number) => applyRows(state, { rows: [row({ active, updatedAt })], complete: true, allowed: ALLOWED, switches, now: 9_000 })
      read(true, 8_000)
      if (byHand) {
        applySignalSwitchWrite(state, key, { on: false, at: 8_100 })
        applySignalSwitchWrite(state, key, { on: true, at: 8_200 })
        expect(markSwitchesRead(state)).toBe(true)
        expect(markSwitchesRead(state)).toBe(false)
      }

      read(false, 500)
      expect(state.switches[key]).toEqual({ on: false, changedAt: 500 })

      read(true, 400)
      expect(state.switches[key]).toEqual({ on: true, changedAt: 400 })
    },
  )
})

describe('applySignalSwitchWrite', () => {
  it('follows the row until a person sets it, and reports only real changes', () => {
    const state = emptyState()
    state.rowsSeen['homebridge-example/door'] = { active: true, severity: 'info', summary: 'x', changedAt: 1 }

    expect(isSignalSwitchOn(state, 'homebridge-example/door')).toBe(true)
    expect(applySignalSwitchWrite(state, 'homebridge-example/door', { on: true, at: 5 })).toBe(false)
    expect(applySignalSwitchWrite(state, 'homebridge-example/door', { on: false, at: 6 })).toBe(true)
    expect(state.switches['homebridge-example/door']).toEqual({ on: false, changedAt: 6, unread: true })
    expect(isSignalSwitchOn(state, 'homebridge-example/door')).toBe(false)
  })

  it('turns on a switch for a signal that has never been written', () => {
    const state = emptyState()

    expect(applySignalSwitchWrite(state, 'homebridge-example/door', { on: true, at: 5 })).toBe(true)
    expect(isSignalSwitchOn(state, 'homebridge-example/door')).toBe(true)
  })
})

describe('pruneLevels', () => {
  it('forgets a level that is no longer configured, so it cannot come back on by itself', () => {
    const state = emptyState()
    state.levels['freezer:warning'] = { on: true, changedAt: 1 }
    state.levels['freezer:critical'] = { on: false, changedAt: 1 }
    state.levels['gone:critical'] = { on: true, changedAt: 1 }

    expect(pruneLevels(state, [leveledAlert('freezer', ['critical'])], [])).toBe(true)
    expect(Object.keys(state.levels)).toEqual(['freezer:critical'])
    expect(pruneLevels(state, [leveledAlert('freezer', ['critical'])], [])).toBe(false)
  })

  it('clears a resolve timer that only a removed level was keeping', () => {
    const state = emptyState()
    state.levels['freezer:warning'] = { on: true, changedAt: 1 }
    state.alerts.freezer = { resolveAt: 60 * MINUTE }

    expect(pruneLevels(state, [{ ...leveledAlert('freezer', ['critical']), resolveAfterMinutes: 60 }], [])).toBe(true)
    expect(state.alerts.freezer).toEqual({ resolveAt: null })
  })

  it('keeps every level of a held alert, whose levels could not be read', () => {
    const state = emptyState()
    state.levels['freezer:warning'] = { on: true, changedAt: 1 }
    state.levels['freezer:info'] = { on: false, changedAt: 1 }

    expect(pruneLevels(state, [], ['freezer'])).toBe(false)
    expect(Object.keys(state.levels).sort()).toEqual(['freezer:info', 'freezer:warning'])
  })
})

describe('pruneSignals', () => {
  it('forgets rows from plugins that are no longer allowed, and switches that were removed', () => {
    const state = emptyState()
    state.rowsSeen['homebridge-gone/door'] = { active: true, severity: 'info', summary: 'x', changedAt: 1 }
    state.rowsSeen['homebridge-example/door'] = { active: true, severity: 'info', summary: 'x', changedAt: 1 }
    state.switches['homebridge-example/door'] = { on: true, changedAt: 1 }
    state.switches['homebridge-example/window'] = { on: true, changedAt: 1 }
    const keep = { allowed: ['homebridge-example'], switches: new Set(['homebridge-example/door']), held: () => false }

    expect(pruneSignals(state, keep)).toBe(true)
    expect(Object.keys(state.rowsSeen)).toEqual(['homebridge-example/door'])
    expect(Object.keys(state.switches)).toEqual(['homebridge-example/door'])
    expect(pruneSignals(state, keep)).toBe(false)
  })

  it('keeps the row and switch of a held signal, whose settings could not be read', () => {
    const state = emptyState()
    state.rowsSeen['homebridge-held/door'] = { active: true, severity: 'info', summary: 'x', changedAt: 1 }
    state.switches['homebridge-held/door'] = { on: true, changedAt: 1 }

    expect(pruneSignals(state, { allowed: [], switches: new Set(), held: (key) => key.startsWith('homebridge-held/') })).toBe(false)
    expect(Object.keys(state.rowsSeen)).toEqual(['homebridge-held/door'])
    expect(Object.keys(state.switches)).toEqual(['homebridge-held/door'])
  })
})

describe('applyKeyChange', () => {
  it('records the first fingerprint without orphaning anything', () => {
    const state = emptyState()

    expect(applyKeyChange(state, 'a')).toEqual({ open: [], maybeOpen: [] })
    expect(state.routingKeyFingerprint).toBe('a')
  })

  it('does nothing when the key is unchanged', () => {
    const state = emptyState()
    applyKeyChange(state, 'a')
    state.delivered['alert:leak'] = { dedupKey: 'x', severity: 'info', openedAt: 1 }

    expect(applyKeyChange(state, 'a')).toEqual({ open: [], maybeOpen: [] })
    expect(state.delivered['alert:leak']).toBeDefined()
  })

  it('clears delivered and rejected records on a new key and names what was orphaned', () => {
    const state = emptyState()
    applyKeyChange(state, 'a')
    state.delivered['alert:leak'] = { dedupKey: 'x', severity: 'info', openedAt: 1 }
    state.rejected['alert:leak'] = { desiredHash: 'h', at: 1, reason: 'r' }

    expect(applyKeyChange(state, 'b')).toEqual({ open: ['alert:leak'], maybeOpen: [] })
    expect(state.delivered).toEqual({})
    expect(state.rejected).toEqual({})
    expect(state.routingKeyFingerprint).toBe('b')
  })

  it('names a resolve that is still owed apart, because that alert was never confirmed open', () => {
    const state = emptyState()
    applyKeyChange(state, 'a')
    state.delivered['alert:leak'] = { dedupKey: 'x', severity: 'critical', openedAt: 1 }
    state.delivered['alert:door'] = { dedupKey: 'y', severity: 'info', openedAt: 1, swept: true }

    expect(applyKeyChange(state, 'b')).toEqual({ open: ['alert:leak'], maybeOpen: ['alert:door'] })
    expect(state.delivered).toEqual({})
  })
})
