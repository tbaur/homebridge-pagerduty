/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The published signal store interface: the exact schema text,
 * its version, and row validation.
 *
 * `CREATE TABLE IF NOT EXISTS` means the first process to run it decides the
 * table. Every writer therefore runs this text unchanged; docs/SIGNALS.md
 * publishes it verbatim and a test asserts the two match. Changing it is an
 * interface change: it needs a new `SIGNAL_INTERFACE_ID`. See DEVELOPMENT.md.
 */

import { CONTROL_CHARACTERS, MAX_SUMMARY_LENGTH, PLUGIN_NAME } from '../settings'
import type { CatalogEntry, SignalRef, SignalRow } from '../types'
import { isSeverity } from '../types'
import { cutToLength } from '../utils/text'

/** The schema, verbatim. See the file header before changing a character. */
export const SIGNAL_SCHEMA_SQL = `PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS signals (
  plugin     TEXT    NOT NULL CHECK (length(plugin) BETWEEN 1 AND 128 AND plugin NOT GLOB '*[^a-z0-9@/._-]*'),
  signal     TEXT    NOT NULL CHECK (length(signal) BETWEEN 1 AND 64 AND signal NOT GLOB '*[^a-z0-9._-]*'),
  active     INTEGER NOT NULL CHECK (active IN (0, 1)),
  severity   TEXT    NOT NULL CHECK (severity IN ('info', 'warning', 'error', 'critical')),
  summary    TEXT    NOT NULL CHECK (length(summary) BETWEEN 1 AND 1024),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin, signal)
) STRICT;`

/**
 * An npm package name, scoped or not, restricted to the characters the schema
 * allows. The schema is the stricter of the two, so it decides.
 */
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

const SIGNAL_NAME = /^[a-z0-9._-]{1,64}$/

const CONTROL_CHARACTER_RUNS = new RegExp(`${CONTROL_CHARACTERS.source}+`, 'g')

/** True for a value usable as a `plugin` column and an allowlist entry. */
export function isValidPluginName(value: unknown): value is string {
  return typeof value === 'string'
    && value.length >= 1
    && value.length <= 128
    && PACKAGE_NAME.test(value)
}

/** True when a package may be allowed to page. */
export function isAllowableSource(value: unknown): value is string {
  return isValidPluginName(value) && value !== PLUGIN_NAME
}

/** True for a value usable as a `signal` column. */
export function isValidSignalName(value: unknown): value is string {
  return typeof value === 'string' && SIGNAL_NAME.test(value)
}

/**
 * Parse `<plugin>/<signal>`.
 *
 * Split at the last `/`, because a scoped package name contains one and a
 * signal name cannot.
 */
export function parseSignalRef(value: unknown): SignalRef | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const slash = value.lastIndexOf('/')
  if (slash <= 0) {
    return undefined
  }
  const plugin = value.slice(0, slash)
  const signal = value.slice(slash + 1)
  return isValidPluginName(plugin) && isValidSignalName(signal) ? { plugin, signal } : undefined
}

/** The persisted-state key for a row: `<plugin>/<signal>`. */
export function signalRefKey(ref: SignalRef): string {
  return `${ref.plugin}/${ref.signal}`
}

/**
 * The key a plugin is stored under in `signals`.
 *
 * Config UI X builds JSON pointers from property names without escaping them,
 * so the `/` of a scoped package breaks the settings screen. A package name
 * cannot contain `:`, so `@scope:name` maps back to `@scope/name` unambiguously.
 */
export function pluginConfigKey(plugin: string): string {
  return plugin.replace('/', ':')
}

/** The package name for a `signals` key, or undefined when it is not one. */
export function pluginFromConfigKey(key: string): string | undefined {
  const plugin = key.replace(':', '/')
  return !plugin.includes(':') && isAllowableSource(plugin) ? plugin : undefined
}

/**
 * `cloud-offline` becomes `Cloud Offline`. Used until the user names the switch.
 *
 * Always a valid HomeKit name: the words are letters and digits joined by
 * spaces. A signal name with no letters or digits, such as `-`, gets
 * `Signal`, because HomeKit refuses a name that does not start and end with
 * one.
 */
export function defaultSignalSwitchName(signal: string): string {
  const words = signal.split(/[-_.]+/).filter((word) => word.length > 0)
  const name = words.map((word) => `${word[0]?.toUpperCase() ?? ''}${word.slice(1)}`).join(' ')
  return name.length > 0 ? name : 'Signal'
}

/**
 * Validate one row as read from SQLite.
 *
 * The `CHECK` constraints already stop a bad write, but the table may have been
 * created by a writer that changed the schema text, so nothing read back is
 * trusted on the strength of the constraints alone.
 */
export function validateRow(raw: Record<string, unknown>): SignalRow | undefined {
  const { plugin, signal, active, severity, summary } = raw
  const updatedAt = typeof raw.updated_at === 'bigint' ? Number(raw.updated_at) : raw.updated_at
  if (!isValidPluginName(plugin) || !isValidSignalName(signal) || !isSeverity(severity)) {
    return undefined
  }
  const activeNumber = typeof active === 'bigint' ? Number(active) : active
  if (activeNumber !== 0 && activeNumber !== 1) {
    return undefined
  }
  const cleanSummary = cleanSummaryText(summary)
  if (cleanSummary === undefined) {
    return undefined
  }
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) {
    return undefined
  }
  return { plugin, signal, active: activeNumber === 1, severity, summary: cleanSummary, updatedAt }
}

/**
 * Validate one row of the list of every plugin's signals. Rows from this
 * plugin's own name are dropped, because it can never be allowed.
 */
export function validateCatalogEntry(raw: Record<string, unknown>): CatalogEntry | undefined {
  const { plugin, signal, severity } = raw
  const summary = cleanSummaryText(raw.summary)
  return isAllowableSource(plugin) && isValidSignalName(signal) && isSeverity(severity) && summary !== undefined
    ? { plugin, signal, severity, summary }
    : undefined
}

/**
 * The summary with each run of control characters replaced by a space and cut
 * to PagerDuty's limit, or undefined when it is not text. The text is sent on
 * to PagerDuty and may be logged, so control characters never get past this
 * point. A long summary is cut rather than rejected, because a rejected row is
 * a missed page: the table counts characters, and a summary it accepts can be
 * longer in the UTF-16 units that the limit here counts.
 */
function cleanSummaryText(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length < 1) {
    return undefined
  }
  return cutToLength(value.replace(CONTROL_CHARACTER_RUNS, ' '), MAX_SUMMARY_LENGTH)
}
