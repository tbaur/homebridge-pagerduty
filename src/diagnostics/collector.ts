/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Opt-in diagnostics collector.
 *
 * It reads only in-memory state through `readGauges`; it never touches the
 * network. The config it echoes is the validated one, so the echo shows what
 * is running rather than what was typed, and the routing key appears only as
 * present.
 */

import { allowedPlugins } from '../signals/config'
import type { DeliveryGauges, DiagnosticsSnapshot, ResolvedConfig } from '../types'

/** Maximum number of recent request latencies retained for percentile math. */
const LATENCY_WINDOW = 200

/** Health classification result. */
export interface HealthRollup {
  health: 'healthy' | 'degraded'
  reasons: string[]
}

interface CollectorOptions {
  pluginVersion: string
  config: ResolvedConfig
  now?: () => number
}

/** Accumulates diagnostics counters and renders heartbeat and snapshot reports. */
export class DiagnosticsCollector {
  private readonly now: () => number
  private readonly startedAtMs: number
  private readonly pluginVersion: string
  private readonly configEcho: Record<string, unknown>
  private requests = 0
  private errors = 0
  private readonly latencies: number[] = []
  private marker = { requests: 0, errors: 0 }

  constructor(options: CollectorOptions) {
    this.now = options.now ?? Date.now
    this.startedAtMs = this.now()
    this.pluginVersion = options.pluginVersion
    this.configEcho = redactConfig(options.config)
  }

  /** One Events API request finished. */
  apiRequest(durationMs: number, ok: boolean): void {
    this.requests += 1
    if (!ok) {
      this.errors += 1
    }
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      this.latencies.push(durationMs)
      if (this.latencies.length > LATENCY_WINDOW) {
        this.latencies.shift()
      }
    }
  }

  /** Nearest-rank percentile (0..100) over the recent-latency window. */
  percentile(p: number): number {
    if (this.latencies.length === 0) {
      return 0
    }
    const sorted = [...this.latencies].sort((left, right) => left - right)
    const rank = Math.ceil((Math.min(100, Math.max(0, p)) / 100) * sorted.length)
    return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] ?? 0
  }

  /** Degraded while pages are not going out, PagerDuty is unreachable, the store is unreadable, or state cannot be saved. */
  rollup(gauges: DeliveryGauges): HealthRollup {
    const reasons: string[] = []
    if (gauges.deliveryFault) {
      reasons.push('deliveryFault')
    }
    if (gauges.outage) {
      reasons.push('pagerDutyUnreachable')
    }
    if (gauges.rejected > 0) {
      reasons.push('eventRejected')
    }
    if (gauges.storeOk === false) {
      reasons.push('signalStoreUnreadable')
    }
    if (!gauges.stateWritable) {
      reasons.push('stateUnwritable')
    }
    return { health: reasons.length > 0 ? 'degraded' : 'healthy', reasons }
  }

  /** Per-interval request deltas plus absolute gauges. */
  buildHeartbeat(gauges: DeliveryGauges): DiagnosticsSnapshot {
    const report = this.buildReport('health', gauges, {
      requests: this.requests - this.marker.requests,
      errors: this.errors - this.marker.errors,
    })
    this.marker = { requests: this.requests, errors: this.errors }
    return report
  }

  /** Cumulative totals plus the redacted config echo. */
  snapshot(msg: string, gauges: DeliveryGauges): DiagnosticsSnapshot {
    const report = this.buildReport(msg, gauges, { requests: this.requests, errors: this.errors })
    report.config = { ...this.configEcho }
    return report
  }

  private buildReport(
    msg: string,
    gauges: DeliveryGauges,
    counters: { requests: number; errors: number },
  ): DiagnosticsSnapshot {
    const { health, reasons } = this.rollup(gauges)
    return {
      msg,
      lifecycle: {
        health,
        reasons,
        uptimeSec: Math.round((this.now() - this.startedAtMs) / 1_000),
        pluginVersion: this.pluginVersion,
      },
      delivery: { ...gauges },
      api: { p50Ms: this.percentile(50), p95Ms: this.percentile(95), ...counters },
    }
  }
}

function isAnythingHeld(config: ResolvedConfig): boolean {
  const { all, plugins, switches } = config.heldSignals
  return all || plugins.length > 0 || switches.plugins.length > 0 || switches.signals.length > 0
}

/**
 * The settings in effect, with the routing key and every alert name and
 * summary left out. Values are the validated ones: a `diagnosticsInterval` of
 * 5 echoes the 30 that runs.
 */
function redactConfig(config: ResolvedConfig): Record<string, unknown> {
  return {
    routingKey: config.routingKey.length > 0,
    region: config.region,
    source: config.source,
    alerts: config.alerts.length,
    heldAlerts: config.heldAlertIds.length,
    maintenanceSwitch: config.maintenance.switch,
    signalPluginsAllowed: allowedPlugins(config).length,
    signalsHeld: isAnythingHeld(config),
    deliveryFaultSensor: config.options.deliveryFaultSensor,
    dryRun: config.options.dryRun,
    diagnosticsInterval: config.options.diagnosticsInterval,
    structuredLogs: config.options.structuredLogs,
  }
}
