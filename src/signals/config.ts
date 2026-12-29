/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Lookups over the validated `signals` settings.
 */

import { MAX_SIGNAL_SWITCHES } from '../settings'
import type { HeldSignals, ResolvedConfig, ResolvedSignal, SignalRef } from '../types'
import { defaultSignalSwitchName, signalRefKey } from './schema'

type SignalConfig = Pick<ResolvedConfig, 'signalPlugins'>

/** Nothing held. */
export function noHeldSignals(): HeldSignals {
  return { all: false, plugins: [], switches: { plugins: [], signals: [] } }
}

/** The plugin in a `<plugin>/<signal>` key. */
export function pluginOf(refKey: string): string {
  return refKey.slice(0, refKey.lastIndexOf('/'))
}

/**
 * True when a signal is held for an invalid entry, by `<plugin>/<signal>`:
 * whether its plugin may page is unknown, so nothing is sent or removed.
 */
export function isSignalHeld(config: Pick<ResolvedConfig, 'heldSignals'>, refKey: string): boolean {
  const held = config.heldSignals
  return held.all || held.plugins.includes(pluginOf(refKey))
}

/**
 * True when a signal's switch is kept as it was, by `<plugin>/<signal>`,
 * because its setting could not be read. Its accessory stays, answering No
 * Response, and a signal that had a switch keeps following it. Every held
 * signal's switch is held too.
 */
export function isSwitchHeld(config: Pick<ResolvedConfig, 'heldSignals'>, refKey: string): boolean {
  const { switches } = config.heldSignals
  return isSignalHeld(config, refKey)
    || switches.signals.includes(refKey)
    || switches.plugins.includes(pluginOf(refKey))
}

/**
 * True when a signal switch's accessory stays although it does not work: a held
 * switch, or one past the cap, because checking one more box must not remove a
 * switch that already exists. Past the cap only the accessory stays. The signal
 * follows its row, because nobody could turn off a page made by hand on a
 * switch that shows No Response.
 */
export function isSwitchAccessoryKept(config: Pick<ResolvedConfig, 'heldSignals' | 'signalPlugins'>, refKey: string): boolean {
  return isSwitchHeld(config, refKey) || signalSwitchesPastCap(config).some((signal) => signalRefKey(signal) === refKey)
}

/** The plugins allowed to page. */
export function allowedPlugins(config: SignalConfig): string[] {
  return config.signalPlugins.filter((entry) => entry.allow).map((entry) => entry.plugin)
}

/**
 * The settings for a signal, or undefined when its plugin may not page.
 *
 * A signal that an allowed plugin starts writing after the user saved the
 * settings screen pages with the defaults, as if every box were left alone.
 */
export function signalSettings(config: SignalConfig, ref: SignalRef): ResolvedSignal | undefined {
  const entry = config.signalPlugins.find((candidate) => candidate.plugin === ref.plugin && candidate.allow)
  if (entry === undefined) {
    return undefined
  }
  return entry.signals.find((candidate) => candidate.signal === ref.signal) ?? {
    plugin: ref.plugin,
    signal: ref.signal,
    enabled: true,
    bypassMaintenance: false,
    switch: false,
    switchName: defaultSignalSwitchName(ref.signal),
  }
}

/** Every signal that asks for a switch, ignoring the cap. */
export function requestedSignalSwitches(config: SignalConfig): ResolvedSignal[] {
  return config.signalPlugins
    .filter((entry) => entry.allow)
    .flatMap((entry) => entry.signals.filter((signal) => signal.enabled && signal.switch))
}

/** The signals that get a switch: those that ask for one, up to the cap. */
export function signalSwitches(config: SignalConfig): ResolvedSignal[] {
  return requestedSignalSwitches(config).slice(0, MAX_SIGNAL_SWITCHES)
}

/** The signals that ask for a switch and get none, because of the cap. */
export function signalSwitchesPastCap(config: SignalConfig): ResolvedSignal[] {
  return requestedSignalSwitches(config).slice(MAX_SIGNAL_SWITCHES)
}
