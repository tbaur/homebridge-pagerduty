/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Configuration validation.
 *
 * Three outcomes, each chosen for what it costs the user when they are wrong.
 *
 * - **Not configured.** No routing key. One log line, nothing started, cached
 *   accessories kept, as verified review requires.
 * - **Invalid.** The file does not describe anything usable. The platform
 *   disables itself and keeps cached accessories, so a typo does not cost
 *   anyone their automations.
 * - **One bad alert.** An entry with a readable `id` but a bad field is
 *   *held*: its state and accessories stay exactly as they were and nothing is
 *   sent for it. Treating it as removed would resolve a live incident. A bad
 *   name never holds an alert; it is fixed instead, with a warning. When the
 *   `id` itself is what broke, the entry could be any alert that is missing
 *   from the list, so all of those are held.
 *
 * Nothing here ever puts the routing key into a message: not its length, not
 * a prefix, not "you typed ... ". Validation says whether it is usable.
 */

import { noHeldSignals, signalSwitches, signalSwitchesPastCap } from '../signals/config'
import { defaultSignalSwitchName, isValidSignalName, pluginConfigKey, pluginFromConfigKey, signalRefKey } from '../signals/schema'
import {
  CONTROL_CHARACTERS,
  DEFAULT_DELIVERY_SENSOR_NAME,
  DEFAULT_MAINTENANCE_MAX_MINUTES,
  DEFAULT_MAINTENANCE_NAME,
  DEFAULT_SOURCE,
  MAX_ALERTS,
  MAX_DIAGNOSTICS_INTERVAL_SEC,
  MAX_LEVELS,
  MAX_MAINTENANCE_MAX_MINUTES,
  MAX_NAME_LENGTH,
  MAX_RESOLVE_AFTER_MINUTES,
  MAX_SIGNAL_SWITCHES,
  MAX_SUMMARY_LENGTH,
  MIN_DIAGNOSTICS_INTERVAL_SEC,
  MIN_MAINTENANCE_MAX_MINUTES,
  SEVERITY_FROM_PLUGIN,
} from '../settings'
import type {
  AlertConfig,
  HeldSignals,
  LevelConfig,
  MaintenanceConfig,
  OptionsConfig,
  PagerDutyPlatformConfig,
  Region,
  ResolvedAccessory,
  ResolvedAlert,
  ResolvedConfig,
  ResolvedLevel,
  ResolvedOptions,
  ResolvedSignal,
  ResolvedSignalPlugin,
  Severity,
  SignalPluginConfig,
  SignalSettingsConfig,
} from '../types'
import { isSeverity } from '../types'
import { forLog } from './redact'
import { cutToLength } from './text'

/** Outcome of validating a platform configuration block. */
export interface ConfigValidationResult {
  status: 'ok' | 'notConfigured' | 'invalid'
  /** Fatal problems. Non-empty exactly when `status` is `invalid`. */
  errors: string[]
  /** Problems worth reporting that do not prevent operation. */
  warnings: string[]
  /** Present exactly when `status` is `ok`. */
  config?: ResolvedConfig
}

/** Pattern for the integration key. Ruleset keys start with `R`; same shape. */
export const ROUTING_KEY_PATTERN = /^[A-Za-z0-9]{32}$/
export const SOURCE_PATTERN = /^[A-Za-z0-9._-]{1,32}$/
export const ALERT_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

/**
 * HomeKit's naming rule, as HAP-NodeJS checks it: a letter or digit at each
 * end, and only letters, digits, spaces and common punctuation between. A name
 * outside it draws a HAP warning and can stop the Home app from adding the
 * accessory.
 */
export const HOMEKIT_NAME_PATTERN = /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]*[\p{L}\p{N}])?$/u

const HOMEKIT_NAME_DISALLOWED = /[^\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]/gu
const SPACE_RUNS = /\p{Zs}+/gu
const LEADING_NON_ALPHANUMERIC = /^[^\p{L}\p{N}]+/u
const TRAILING_NON_ALPHANUMERIC = /[^\p{L}\p{N}]+$/u

const MAX_LISTED_SKIPPED_SWITCHES = 5

type AlertOutcome =
  | { kind: 'ok'; alert: ResolvedAlert }
  | { kind: 'held'; id: string }
  | { kind: 'skip' }

/**
 * Validate a platform configuration block.
 *
 * Never throws: the platform needs the errors and warnings in order to report
 * them, and a configuration problem should produce a diagnosable log rather
 * than an exception during Homebridge startup.
 */
export function validateConfig(raw: unknown): ConfigValidationResult {
  const errors: string[] = []
  const warnings: string[] = []
  if (typeof raw !== 'object' || raw === null) {
    return { status: 'invalid', errors: ['platform configuration is missing'], warnings }
  }
  const config = raw as PagerDutyPlatformConfig
  const key = validateRoutingKey(config.routingKey, errors, warnings)
  if (key === 'absent') {
    return { status: 'notConfigured', errors, warnings }
  }
  const region = validateRegion(config.region, warnings)
  const source = validateSource(config.source, errors, warnings)
  const { plugins: signalPlugins, held: heldSignals } = validateSignalPlugins(config.signals, warnings)
  const { alerts, heldAlertIds, holdsUnlistedAlerts } = validateAlerts(config.alerts, errors, warnings)
  const { maintenance, heldMaintenance } = validateMaintenance(config.maintenance, warnings)
  const options = validateOptions(config.options, warnings)
  if (errors.length > 0 || key === undefined || source === undefined) {
    return { status: 'invalid', errors, warnings }
  }
  return {
    status: 'ok',
    errors,
    warnings,
    config: {
      routingKey: key.key,
      region,
      source,
      alerts,
      heldAlertIds,
      holdsUnlistedAlerts,
      maintenance,
      heldMaintenance,
      signalPlugins,
      heldSignals,
      options,
    },
  }
}

/**
 * The maintenance switch's settings. When it cannot be read whether the switch
 * is wanted, it is held: reading that as "no" would remove the switch with its
 * automations and end maintenance that is on.
 */
function validateMaintenance(value: unknown, warnings: string[]): Pick<ResolvedConfig, 'maintenance' | 'heldMaintenance'> {
  const settings: MaintenanceConfig = isPlainObject(value) ? value : {}
  let heldMaintenance = false
  if (value !== undefined && value !== null && !isPlainObject(value)) {
    warnings.push(`maintenance is not an object; the maintenance switch is ${SWITCH_KEPT}`)
    heldMaintenance = true
  } else if (!isBooleanOrUnset(settings.switch)) {
    warnings.push(`maintenance.switch is not true or false; the maintenance switch is ${SWITCH_KEPT}`)
    heldMaintenance = true
  }
  return {
    heldMaintenance,
    maintenance: {
      switch: settings.switch === true,
      name: validateAccessoryName({ value: settings.name, label: 'maintenance.name', fallback: DEFAULT_MAINTENANCE_NAME, warnings }),
      maxMinutes: clampInteger({
        value: settings.maxMinutes,
        label: 'maintenance.maxMinutes',
        range: [MIN_MAINTENANCE_MAX_MINUTES, MAX_MAINTENANCE_MAX_MINUTES],
        fallback: DEFAULT_MAINTENANCE_MAX_MINUTES,
        warnings,
      }),
    },
  }
}

function validateRoutingKey(
  value: unknown,
  errors: string[],
  warnings: string[],
): { key: string } | 'absent' | undefined {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return 'absent'
  }
  if (typeof value !== 'string') {
    errors.push('routingKey must be a string')
    return undefined
  }
  const trimmed = value.trim()
  if (!ROUTING_KEY_PATTERN.test(trimmed)) {
    errors.push('routingKey is not a 32-character PagerDuty integration key: copy the Integration Key of an Events API v2 integration')
    return undefined
  }
  if (trimmed !== value) {
    // Said without quoting anything. A pasted key often carries a newline.
    warnings.push('routingKey had surrounding whitespace; trimmed')
  }
  return { key: trimmed }
}

function validateRegion(value: unknown, warnings: string[]): Region {
  if (value === undefined || value === null) {
    return 'us'
  }
  if (value === 'us' || value === 'eu') {
    return value
  }
  warnings.push(`region ${forLog(value)} is not us or eu; using us`)
  return 'us'
}

/**
 * `source` starts every new `dedup_key`. A resolve reuses the key recorded
 * when the alert opened, so changing `source` resolves each open alert and
 * opens it again under the new key, which pages again.
 *
 * Unset, `null` or blank uses the default, because some tools write a cleared
 * field that way and stopping the platform would stop every page. Any other
 * value that does not fit is fatal: guessing a value could merge these alerts
 * with those of another install that shares the integration key.
 */
function validateSource(value: unknown, errors: string[], warnings: string[]): string | undefined {
  if (value === undefined) {
    return DEFAULT_SOURCE
  }
  if (value === null || (typeof value === 'string' && value.trim() === '')) {
    warnings.push(`source is blank; using ${DEFAULT_SOURCE}`)
    return DEFAULT_SOURCE
  }
  if (typeof value !== 'string' || !SOURCE_PATTERN.test(value)) {
    errors.push('source must be 1-32 letters, digits, dot, underscore or hyphen')
    return undefined
  }
  return value
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** What {@link validateSignalPlugins} found. */
interface SignalSettingsResult {
  plugins: ResolvedSignalPlugin[]
  held: HeldSignals
}

const HELD = 'held until fixed (nothing is sent or removed)'
const SWITCH_KEPT = 'kept as it is until fixed'

/** Absent, `null` or a boolean. `null` is how some tools write "not set". */
function isBooleanOrUnset(value: unknown): value is boolean | null | undefined {
  return value === undefined || value === null || typeof value === 'boolean'
}

/**
 * `signals`: one entry per plugin, keyed by `pluginConfigKey`.
 *
 * Never fails the config: the settings screen for this section is built from
 * other plugins' data, and nothing in it may stop the user's own alerts. A
 * mistake costs only what it must, because each fallback either drops a page
 * or removes something:
 *
 * - The whole value, a plugin's entry, or its `allow` unreadable: held. It is
 *   unknown whether the plugin may page, so nothing is sent or removed.
 * - A plugin's `signals`, a signal's settings, or its `switch` unreadable: the
 *   signal still pages with the defaults for what could not be read, and only
 *   its switch is held, because unchecking the box would delete it.
 * - `enabled` or `bypassMaintenance` unreadable: the default, with a warning.
 * - A key that names nothing usable, which no earlier start could have read
 *   either: skipped.
 */
function validateSignalPlugins(value: unknown, warnings: string[]): SignalSettingsResult {
  const held = noHeldSignals()
  const plugins: ResolvedSignalPlugin[] = []
  if (value === undefined || value === null) {
    return { plugins, held }
  }
  if (!isPlainObject(value)) {
    warnings.push(`signals is not an object; every plugin's signals are ${HELD}`)
    return { plugins, held: { ...held, all: true } }
  }
  for (const [key, entry] of Object.entries(value)) {
    const plugin = pluginFromConfigKey(key)
    if (plugin === undefined) {
      warnings.push(`signals: ${forLog(key)} is not a package name; skipped`)
    } else if (plugins.some((existing) => existing.plugin === plugin) || held.plugins.includes(plugin)) {
      warnings.push(`signals: ${plugin} appears twice; the second entry is skipped`)
    } else if (!isPlainObject(entry)) {
      warnings.push(`signals.${pluginConfigKey(plugin)} is not an object; ${HELD}`)
      held.plugins.push(plugin)
    } else if (!isBooleanOrUnset(entry.allow)) {
      warnings.push(`signals.${pluginConfigKey(plugin)}.allow is not true or false; ${HELD}`)
      held.plugins.push(plugin)
    } else {
      plugins.push(validateSignalPlugin(plugin, entry, { warnings, held }))
    }
  }
  return { plugins, held }
}

function validateSignalPlugin(
  plugin: string,
  entry: SignalPluginConfig,
  context: { warnings: string[]; held: HeldSignals },
): ResolvedSignalPlugin {
  const { warnings, held } = context
  const label = `signals.${pluginConfigKey(plugin)}`
  if (entry.signals !== undefined && entry.signals !== null && !isPlainObject(entry.signals)) {
    warnings.push(`${label}.signals is not an object; its signals page with the plugin's settings, and their switches are ${SWITCH_KEPT}`)
    held.switches.plugins.push(plugin)
  }
  const signals: ResolvedSignal[] = []
  for (const [name, settings] of Object.entries(isPlainObject(entry.signals) ? entry.signals : {})) {
    if (!isValidSignalName(name)) {
      warnings.push(`${label}: ${forLog(name)} is not a signal name; skipped`)
    } else if (!isPlainObject(settings)) {
      warnings.push(`${label}.signals.${name} is not an object; it pages with the plugin's settings, and its switch is ${SWITCH_KEPT}`)
      held.switches.signals.push(signalRefKey({ plugin, signal: name }))
    } else {
      signals.push(validateSignalSettings({ plugin, signal: name }, settings, context))
    }
  }
  return { plugin, allow: entry.allow === true, signals }
}

function validateSignalSettings(
  ref: { plugin: string; signal: string },
  settings: SignalSettingsConfig,
  context: { warnings: string[]; held: HeldSignals },
): ResolvedSignal {
  const { warnings, held } = context
  const label = `signals.${pluginConfigKey(ref.plugin)}.signals.${ref.signal}`
  const summary = validateSummaryOverride(settings.summary, `${label}.summary`, warnings)
  const severity = validateSeverityOverride(settings.severity, `${label}.severity`, warnings)
  if (!isBooleanOrUnset(settings.switch)) {
    warnings.push(`${label}.switch is not true or false; the signal still pages, and its switch is ${SWITCH_KEPT}`)
    held.switches.signals.push(signalRefKey(ref))
  }
  return {
    ...ref,
    enabled: booleanSetting({ value: settings.enabled, label: `${label}.enabled`, fallback: true, warnings }),
    ...(summary === undefined ? {} : { summary }),
    ...(severity === undefined ? {} : { severity }),
    bypassMaintenance: booleanSetting({ value: settings.bypassMaintenance, label: `${label}.bypassMaintenance`, fallback: false, warnings }),
    switch: settings.switch === true,
    switchName: validateAccessoryName({
      value: settings.switchName,
      label: `${label}.switchName`,
      fallback: defaultSignalSwitchName(ref.signal),
      warnings,
    }),
  }
}

/** A checkbox. Unset or `null` is the default; anything else that is not a boolean is too, with a warning. */
function booleanSetting(input: { value: unknown; label: string; fallback: boolean; warnings: string[] }): boolean {
  const { value, label, fallback, warnings } = input
  if (typeof value === 'boolean') {
    return value
  }
  if (value !== undefined && value !== null) {
    warnings.push(`${label} is not true or false; using ${String(fallback)}`)
  }
  return fallback
}

/** Blank keeps the plugin's text. A bad value does too, with a warning. */
function validateSummaryOverride(value: unknown, label: string, warnings: string[]): string | undefined {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return undefined
  }
  if (typeof value !== 'string') {
    warnings.push(`${label} is not text; using the plugin's text`)
    return undefined
  }
  const problems: string[] = []
  const summary = validateText({ value, field: label, max: MAX_SUMMARY_LENGTH, problems })
  if (summary === undefined) {
    warnings.push(`${problems.join('; ')}; using the plugin's text`)
  }
  return summary
}

function validateSeverityOverride(value: unknown, label: string, warnings: string[]): Severity | undefined {
  if (value === undefined || value === SEVERITY_FROM_PLUGIN || value === '') {
    return undefined
  }
  if (isSeverity(value)) {
    return value
  }
  warnings.push(`${label} ${forLog(value)} is not a severity; using the plugin's`)
  return undefined
}

function validateAlerts(
  value: unknown,
  errors: string[],
  warnings: string[],
): Pick<ResolvedConfig, 'alerts' | 'heldAlertIds' | 'holdsUnlistedAlerts'> {
  const alerts: ResolvedAlert[] = []
  const heldAlertIds: string[] = []
  let holdsUnlistedAlerts = false
  if (value === undefined || value === null) {
    return { alerts, heldAlertIds, holdsUnlistedAlerts }
  }
  if (!Array.isArray(value)) {
    errors.push('alerts must be a list')
    return { alerts, heldAlertIds, holdsUnlistedAlerts }
  }
  const seen = new Set<string>()
  const overLimit: string[] = []
  for (const [index, entry] of (value as unknown[]).entries()) {
    const outcome = validateAlert(entry, index, warnings)
    if (outcome.kind === 'skip') {
      holdsUnlistedAlerts = true
      continue
    }
    const id = outcome.kind === 'ok' ? outcome.alert.id : outcome.id
    if (seen.has(id)) {
      warnings.push(`alerts[${index}] repeats id ${id}; skipping the duplicate`)
      holdsUnlistedAlerts = true
      continue
    }
    seen.add(id)
    if (outcome.kind === 'ok' && alerts.length < MAX_ALERTS) {
      alerts.push(outcome.alert)
    } else {
      // Past the limit, an alert is held like an invalid one: the others keep
      // paging, and nothing it had open or in HomeKit is removed.
      if (outcome.kind === 'ok') {
        overLimit.push(id)
      }
      heldAlertIds.push(id)
    }
  }
  if (overLimit.length > 0) {
    const names = overLimit.length === 1 ? overLimit[0] : `${overLimit.slice(0, -1).join(', ')} and ${overLimit.at(-1)}`
    warnings.push(`at most ${MAX_ALERTS} alerts page; ${names} ${overLimit.length === 1 ? 'is' : 'are'} held until the list is shorter (nothing is sent or removed)`)
  }
  if (holdsUnlistedAlerts) {
    warnings.push('until the alerts entry above is fixed, every alert that is missing from the list is held, '
      + 'because the entry may be one of them (nothing is sent or removed)')
  }
  return { alerts, heldAlertIds, holdsUnlistedAlerts }
}

function validateAlert(entry: unknown, index: number, warnings: string[]): AlertOutcome {
  const label = `alerts[${index}]`
  if (typeof entry !== 'object' || entry === null) {
    warnings.push(`${label} is not an object; skipped`)
    return { kind: 'skip' }
  }
  const alert = entry as AlertConfig
  if (typeof alert.id !== 'string' || !ALERT_ID_PATTERN.test(alert.id)) {
    warnings.push(`${label} has no usable id (lowercase letters, digits and hyphens, starting with a letter); skipped`)
    return { kind: 'skip' }
  }
  const id = alert.id
  const problems: string[] = []
  const name = alertPrefix({ id, value: alert.name, warnings })
  const summary = validateText({ value: alert.summary, field: 'summary', max: MAX_SUMMARY_LENGTH, problems })
  const levels = validateLevels(alert.levels, name, problems)
  const resolveAfterMinutes = validateMinutes(alert.resolveAfterMinutes, problems)
  const bypassMaintenance = booleanSetting({ value: alert.bypassMaintenance, label: `alert ${id}: bypassMaintenance`, fallback: false, warnings })
  if (summary === undefined || levels === undefined || problems.length > 0) {
    warnings.push(`alert ${id} is held until fixed (nothing is sent or removed): ${problems.join('; ')}`)
    return { kind: 'held', id }
  }
  return {
    kind: 'ok',
    alert: {
      id,
      name,
      summary,
      levels,
      resolveAfterMinutes,
      bypassMaintenance,
    },
  }
}

function validateText(input: {
  value: unknown
  field: string
  max: number
  problems: string[]
}): string | undefined {
  const { value, field, max, problems } = input
  if (typeof value !== 'string' || value.trim().length === 0) {
    problems.push(`${field} is missing`)
    return undefined
  }
  const text = value.trim()
  if (CONTROL_CHARACTERS.test(text)) {
    problems.push(`${field} contains control characters`)
    return undefined
  }
  if (text.length > max) {
    problems.push(`${field} is longer than ${max} characters`)
    return undefined
  }
  return text
}

/**
 * A name HomeKit accepts, made from `value`: disallowed characters become
 * spaces, and each end is trimmed back to a letter or digit. A name that is
 * already valid comes back unchanged. Empty when nothing usable is left.
 */
export function homeKitName(value: string): string {
  const prefix = homeKitPrefix(value)
  const cleaned = prefix.replace(TRAILING_NON_ALPHANUMERIC, '')
  // Trimming the end can strand an opening parenthesis: `Sump (basement)`
  // would become `Sump (basement`. Drop the parentheses instead.
  if (cleaned === prefix || count(cleaned, '(') === count(cleaned, ')')) {
    return cleaned
  }
  return homeKitPrefix(cleaned.replace(/[()]/g, ' ').replace(SPACE_RUNS, ' ')).replace(TRAILING_NON_ALPHANUMERIC, '')
}

/**
 * {@link homeKitName} for text that a level's severity will follow, so only
 * its start has to be a letter or digit. `Sump (basement)` stays as it is,
 * because `Sump (basement) Critical` is a valid name. Runs of spaces are
 * collapsed only where a character was replaced, so a valid name keeps its
 * spacing.
 */
function homeKitPrefix(value: string): string {
  const replaced = value.replace(HOMEKIT_NAME_DISALLOWED, ' ')
  const spaced = replaced === value ? value : replaced.replace(SPACE_RUNS, ' ')
  return spaced.replace(LEADING_NON_ALPHANUMERIC, '').trimEnd()
}

function count(text: string, character: string): number {
  return text.split(character).length - 1
}

/**
 * An alert's accessory prefix, made safe for HomeKit.
 *
 * Never holds the alert: holding sends nothing, and a name is not worth a
 * missed page. A missing name, or one with nothing usable in it, falls back
 * to the alert id. Control characters and anything else HomeKit refuses are
 * cleaned, and a name that is too long is cut short. Each fix is a warning.
 */
function alertPrefix(input: { id: string; value: unknown; warnings: string[] }): string {
  const { id, value, warnings } = input
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    warnings.push(`alert ${id}: name is missing; using ${id}`)
    return id
  }
  if (typeof value !== 'string') {
    warnings.push(`alert ${id}: name is not text; using ${id}`)
    return id
  }
  const text = value.trim()
  const cleaned = homeKitPrefix(text)
  const tooLong = cleaned.length > MAX_NAME_LENGTH
  const fitted = tooLong ? cutToLength(cleaned, MAX_NAME_LENGTH).trimEnd() : cleaned
  const prefix = fitted.length > 0 ? fitted : id
  if (prefix !== text) {
    const reasons: string[] = []
    if (CONTROL_CHARACTERS.test(text)) {
      reasons.push('contains control characters')
    } else if (cleaned !== text) {
      reasons.push('is not a valid HomeKit name')
    }
    if (tooLong) {
      reasons.push(`is longer than ${MAX_NAME_LENGTH} characters`)
    }
    warnings.push(`alert ${id}: name ${forLog(text)} ${reasons.join(' and ')}; using ${forLog(prefix)}`)
  }
  return prefix
}

/** An optional accessory name. A bad value keeps the default rather than holding the accessory. */
function validateAccessoryName(input: { value: unknown; label: string; fallback: string; warnings: string[] }): string {
  const { value, label, fallback, warnings } = input
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return fallback
  }
  if (typeof value !== 'string') {
    warnings.push(`${label} is not text; using ${forLog(fallback)}`)
    return fallback
  }
  const problems: string[] = []
  const name = validateText({ value, field: label, max: MAX_NAME_LENGTH, problems })
  if (name === undefined) {
    warnings.push(`${problems.join('; ')}; using ${forLog(fallback)}`)
    return fallback
  }
  const cleaned = homeKitName(name)
  if (cleaned !== name) {
    const used = cleaned.length > 0 ? cleaned : fallback
    warnings.push(`${label} ${forLog(name)} is not a valid HomeKit name; using ${forLog(used)}`)
    return used
  }
  return name
}

/** Each level is a switch named with the alert's prefix and its severity, so the name always says which switch it is. */
function validateLevels(value: unknown, prefix: string, problems: string[]): ResolvedLevel[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LEVELS) {
    problems.push(`levels must list 1 to ${MAX_LEVELS} entries`)
    return undefined
  }
  const severities: Severity[] = []
  for (const entry of value as unknown[]) {
    const level = (typeof entry === 'object' && entry !== null ? entry : {}) as LevelConfig
    if (!isSeverity(level.severity) || severities.includes(level.severity)) {
      problems.push('each level needs a distinct severity: info, warning, error or critical')
      return undefined
    }
    severities.push(level.severity)
  }
  return severities.map((severity) => ({ severity, name: levelSwitchName(prefix, severity) }))
}

/**
 * `Leak Critical`, within HomeKit's budget.
 *
 * A long prefix is cut short with no ellipsis, because HomeKit does not accept
 * `\u2026` in a name. The cut falls between characters, never inside one that
 * takes two UTF-16 units, which would leave half a character that HomeKit
 * rejects. The severity ends the name, so the cut needs no other tidying.
 */
export function levelSwitchName(prefix: string, severity: Severity): string {
  const suffix = `${severity[0]?.toUpperCase() ?? ''}${severity.slice(1)}`
  const combined = `${prefix} ${suffix}`
  if (combined.length <= MAX_NAME_LENGTH) {
    return combined
  }
  return `${cutToLength(prefix, MAX_NAME_LENGTH - suffix.length - 1).trimEnd()} ${suffix}`
}

function validateMinutes(value: unknown, problems: string[]): number {
  // Null too: the settings screen may save a cleared number box as null, and
  // holding the alert for it would stop it paging.
  if (value === undefined || value === null) {
    return 0
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_RESOLVE_AFTER_MINUTES) {
    problems.push(`resolveAfterMinutes must be a whole number from 0 to ${MAX_RESOLVE_AFTER_MINUTES}`)
    return 0
  }
  return value
}

function validateOptions(value: unknown, warnings: string[]): ResolvedOptions {
  if (value !== undefined && value !== null && !isPlainObject(value)) {
    warnings.push('options is not an object; using the defaults')
  }
  const options: OptionsConfig = isPlainObject(value) ? value : {}
  const checkbox = (name: 'deliveryFaultSensor' | 'dryRun' | 'structuredLogs', fallback: boolean): boolean => (
    booleanSetting({ value: options[name], label: `options.${name}`, fallback, warnings })
  )
  return {
    deliveryFaultSensor: checkbox('deliveryFaultSensor', true),
    deliveryFaultSensorName: validateAccessoryName({
      value: options.deliveryFaultSensorName,
      label: 'options.deliveryFaultSensorName',
      fallback: DEFAULT_DELIVERY_SENSOR_NAME,
      warnings,
    }),
    dryRun: checkbox('dryRun', false),
    diagnosticsInterval: resolveDiagnosticsIntervalSec(options.diagnosticsInterval, warnings),
    structuredLogs: checkbox('structuredLogs', false),
  }
}

function clampInteger(input: {
  value: unknown
  label: string
  range: [number, number]
  fallback: number
  warnings: string[]
}): number {
  const { value, label, range, fallback, warnings } = input
  if (value === undefined || value === null) {
    return fallback
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    warnings.push(`${label} is not a number; using ${fallback}`)
    return fallback
  }
  const clamped = Math.min(range[1], Math.max(range[0], Math.round(value)))
  if (clamped !== value) {
    warnings.push(`${label} clamped to ${clamped}`)
  }
  return clamped
}

/**
 * Resolve the diagnostics heartbeat interval.
 *
 * `0` and anything not a number is off. Values between 1 and 29 clamp up to
 * 30 so a typo does not silently disable the heartbeat.
 */
export function resolveDiagnosticsIntervalSec(value: unknown, warnings?: string[]): number {
  if (value === undefined || value === 0) {
    return 0
  }
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric) || numeric < 0) {
    warnings?.push('options.diagnosticsInterval is not a usable number; diagnostics stay off')
    return 0
  }
  const rounded = Math.round(numeric)
  if (rounded === 0) {
    return 0
  }
  const clamped = Math.min(MAX_DIAGNOSTICS_INTERVAL_SEC, Math.max(MIN_DIAGNOSTICS_INTERVAL_SEC, rounded))
  if (clamped !== numeric) {
    warnings?.push(`options.diagnosticsInterval clamped to ${clamped}s`)
  }
  return clamped
}

/**
 * Expand a configuration into the accessories to expose.
 *
 * Two tiles sharing a name still work but make Siri ambiguous, so duplicates
 * are warned about once here.
 */
export function resolveAccessories(config: ResolvedConfig, warnings?: string[]): ResolvedAccessory[] {
  const accessories: ResolvedAccessory[] = []
  for (const alert of config.alerts) {
    for (const level of alert.levels) {
      accessories.push({ kind: 'alert', name: level.name, alertId: alert.id, severity: level.severity })
    }
  }
  accessories.push(...resolveSignalSwitches(config, warnings))
  if (config.maintenance.switch) {
    accessories.push({ kind: 'maintenance', name: config.maintenance.name })
  }
  if (config.options.deliveryFaultSensor) {
    accessories.push({ kind: 'delivery', name: config.options.deliveryFaultSensorName })
  }
  const counts = new Map<string, number>()
  for (const accessory of accessories) {
    counts.set(accessory.name, (counts.get(accessory.name) ?? 0) + 1)
  }
  for (const [name, count] of counts) {
    if (count > 1) {
      warnings?.push(`duplicate name: ${forLog(name)} (${count})`)
    }
  }
  return accessories
}

/** A switch for each signal that asks for one, from allowed plugins only, up to the cap. */
function resolveSignalSwitches(config: ResolvedConfig, warnings?: string[]): ResolvedAccessory[] {
  const skipped = signalSwitchesPastCap(config)
  if (skipped.length > 0) {
    const names = skipped.slice(0, MAX_LISTED_SKIPPED_SWITCHES).map(signalRefKey).join(', ')
    const rest = skipped.length - MAX_LISTED_SKIPPED_SWITCHES
    warnings?.push(`at most ${MAX_SIGNAL_SWITCHES} signal switches are created; skipped ${names}${rest > 0 ? ` and ${rest} more` : ''}. `
      + 'A switch that one of them already had is kept, showing No Response, until fewer are checked, and its signal follows the plugin')
  }
  return signalSwitches(config).map((signal) => ({
    kind: 'signal',
    name: signal.switchName,
    signal: { plugin: signal.plugin, signal: signal.signal },
  }))
}
