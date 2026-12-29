/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The platform: accessory lifecycle and wiring.
 *
 * It owns two things and delegates everything else to the controller.
 *
 * **Which accessories exist.** Configuration is validated once, expanded into
 * a list of accessories, and reconciled against what Homebridge restored from
 * its cache. Adopting a restored accessory rather than recreating it is what
 * keeps a tile attached to its room, its scenes and its automations.
 *
 * **What happens when configuration is unusable.** The platform disables
 * itself and leaves cached accessories registered, so HomeKit shows No
 * Response instead of losing the rooms built on them. Only a usable config
 * unregisters anything: an alert switch when its alert `id` is removed, and a
 * signal switch when its box is unchecked, its signal is muted or its plugin is
 * no longer allowed. Whatever is held keeps its accessories: an alert, a signal
 * or the maintenance switch that could not be read, and a signal switch past
 * the cap. While anything is held, an accessory that no longer says what it is
 * stays too, because it may be one of those.
 *
 * It also takes the storage directory's instance lock before it starts, so a
 * second copy of the plugin in another child bridge waits instead of sharing
 * the state file.
 */

import { hostname } from 'node:os'
import { join } from 'node:path'

import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge' with { 'resolution-mode': 'import' }

import { AlertController } from './controller'
import {
  AlertSwitch,
  DeliverySensor,
  MaintenanceSwitch,
  noResponse,
  refuseUnidentified,
  SignalSwitch,
  type AccessoryHost,
  type AccessoryInit,
  type BaseAccessory,
} from './devices'
import { DiagnosticsCollector } from './diagnostics/collector'
import { DynamicSchemaWriter } from './dynamic-schema'
import { formatDiagnosticLine, formatHealthTransitionLine } from './diagnostics/format'
import {
  DATA_DIR_NAME,
  LOCK_CHECK_MS,
  LOCK_FILE_NAME,
  PLATFORM_NAME,
  PLUGIN_NAME,
  readPluginVersion,
  UUID_PREFIX,
} from './settings'
import { isSwitchAccessoryKept, signalSwitchesPastCap } from './signals/config'
import { signalRefKey } from './signals/schema'
import { isAlertHeld } from './state/desired'
import { InstanceLock, type LockHolder, type LockResult } from './state/instance-lock'
import type {
  AccessoryContext,
  DeliveryGauges,
  DiagnosticsSnapshot,
  ResolvedAccessory,
  ResolvedConfig,
  Severity,
  SignalRef,
} from './types'
import {
  type AccessoryChanges,
  accessoryIdentityKey,
  bindAccessoryContext,
  describeError,
  forLog,
  formatStartupReport,
  parseAccessoryContext,
  resolveAccessories,
  StateUnreadableError,
  validateConfig,
} from './utils'

/**
 * APIs that already have a running instance.
 *
 * Two instances in one process would share one state file and generate the
 * same UUIDs. `config.schema.json` sets `singular`, so this only catches a
 * hand-edited config.json.
 */
const runningInstances = new WeakSet<API>()

const MODELS: Record<AccessoryContext['kind'], string> = {
  alert: 'Alert Switch',
  signal: 'Signal Switch',
  maintenance: 'Maintenance Switch',
  delivery: 'Delivery Sensor',
}

/** Homebridge's dynamic platform for PagerDuty alerts. */
export class PagerDutyPlatform implements DynamicPlatformPlugin, AccessoryHost {
  readonly api: API

  readonly log: Logging

  readonly pluginVersion: string

  private readonly restored = new Map<string, PlatformAccessory>()

  private readonly handlers = new Map<string, BaseAccessory>()

  /** Created once the config is known to be usable; diagnostics report only a running platform. */
  private diagnostics: DiagnosticsCollector | undefined

  private controller: AlertController | undefined

  private schemaWriter: DynamicSchemaWriter | undefined

  private config: ResolvedConfig | undefined

  private diagnosticsTimer: ReturnType<typeof setInterval> | undefined

  private lock: InstanceLock | undefined

  /** The heartbeat while this instance runs, or the retry while it waits for the lock. */
  private lockTimer: ReturnType<typeof setInterval> | undefined

  private lastDiagnosticsHealth: 'healthy' | 'degraded' | null = null

  constructor(log: Logging, platformConfig: PlatformConfig, api: API) {
    this.log = log
    this.api = api
    this.pluginVersion = readPluginVersion(log)
    if (runningInstances.has(api)) {
      this.log.error('a second PagerDuty platform is configured; only one is supported per Homebridge. This one is disabled: remove the extra PagerDuty block from config.json')
      return
    }
    runningInstances.add(api)

    const result = validateConfig(platformConfig)
    for (const warning of result.warnings) {
      this.log.warn(warning)
    }
    if (result.status !== 'ok' || result.config === undefined) {
      if (result.status === 'notConfigured') {
        this.log.info('no routingKey set; PagerDuty is not started')
      } else {
        for (const error of result.errors) {
          this.log.error(error)
        }
        this.log.error('platform disabled; cached accessories kept. Nothing pages until the settings named above are fixed and Homebridge restarts')
      }
      api.on('didFinishLaunching', () => this.keepRestoredUnavailable())
      return
    }
    const config = result.config
    this.config = config
    this.diagnostics = new DiagnosticsCollector({ pluginVersion: this.pluginVersion, config })
    api.on('didFinishLaunching', () => this.start(config))
    api.on('shutdown', () => {
      void this.stop()
    })
  }

  get hap(): API['hap'] {
    return this.api.hap
  }

  /** Homebridge hands back every accessory it restored from its cache. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.restored.set(accessory.UUID, accessory)
  }

  // --- Lifecycle ---------------------------------------------------------------

  /**
   * Start once this instance holds the storage directory's lock. While another
   * live instance holds it, keep the cached accessories at No Response and try
   * again on a timer.
   */
  private start(config: ResolvedConfig): void {
    const lock = new InstanceLock({ path: join(this.api.user.storagePath(), DATA_DIR_NAME, LOCK_FILE_NAME) })
    this.lock = lock
    if (this.tryLock(lock, true)) {
      this.run(lock, config)
      return
    }
    this.waitForLock(lock, config)
  }

  /** Answer No Response, and start once the lock can be taken. */
  private waitForLock(lock: InstanceLock, config: ResolvedConfig): void {
    this.keepRestoredUnavailable()
    this.lockTimer = setInterval(() => {
      if (this.tryLock(lock, false)) {
        clearInterval(this.lockTimer)
        this.lockTimer = undefined
        this.log.info('the other instance is gone; starting')
        this.run(lock, config)
      }
    }, LOCK_CHECK_MS)
    this.lockTimer.unref()
  }

  /**
   * True when this instance may start.
   *
   * On the first try, a file system error lets it start: the state file would
   * hit the same error and disable the platform with a clear reason, and
   * failing closed here would only hide that reason. The heartbeat then keeps
   * trying to take the lock. While waiting for another instance, an error
   * keeps it waiting, because that instance is still there.
   */
  private tryLock(lock: InstanceLock, firstTry: boolean): boolean {
    let result: ReturnType<InstanceLock['acquire']>
    try {
      result = lock.acquire()
    } catch (error) {
      if (!firstTry) {
        this.log.debug(`instance lock could not be checked (${describeError(error)}); still waiting`)
        return false
      }
      this.log.warn(`instance lock could not be checked (${describeError(error)}); starting without it`)
      return true
    }
    if (!result.held && firstTry) {
      this.log.error(`another homebridge-pagerduty instance (${describeHolder(result.holder)}) is using this storage directory. `
        + 'Only one may run per Homebridge install; this one waits, and its accessories show No Response')
    }
    return result.held
  }

  private run(lock: InstanceLock, config: ResolvedConfig): void {
    const controller = new AlertController({
      config,
      log: this.log,
      storageDir: this.api.user.storagePath(),
      pluginVersion: this.pluginVersion,
      onRequest: (durationMs, ok) => this.diagnostics?.apiRequest(durationMs, ok),
    })
    try {
      controller.start()
    } catch (error) {
      const [why, action] = error instanceof StateUnreadableError
        ? ['saved state could not be loaded', 'check that the homebridge-pagerduty folder in the Homebridge storage directory, and the state.json in it, can be read and written']
        : ['startup failed', 'please report this with the log']
      this.log.error(`${why}: ${describeError(error)}. Platform disabled; cached accessories kept. Nothing pages until this is fixed: ${action}`)
      this.keepRestoredUnavailable()
      lock.release()
      return
    }
    this.controller = controller
    this.startHeartbeat(lock, config)
    this.startSettingsScreen(controller, config)
    const warnings: string[] = []
    const accessories = resolveAccessories(config, warnings)
    for (const warning of warnings) {
      this.log.warn(warning)
    }
    const changes = this.syncAccessories(accessories, config)
    const report = formatStartupReport({
      config,
      accessories,
      pluginVersion: this.pluginVersion,
      changes,
      catalog: controller.signalCatalog(),
    })
    for (const line of report) {
      this.log.info(line)
    }
    controller.onChange(() => this.refreshAll())
    this.refreshAll()
    this.startDiagnostics()
    this.log.info('Platform ready')
  }

  /** Keep the Plugin Signals section of the settings screen in line with the signal store. */
  private startSettingsScreen(controller: AlertController, config: ResolvedConfig): void {
    const writer = new DynamicSchemaWriter({ storageDir: this.api.user.storagePath(), log: this.log })
    this.schemaWriter = writer
    const write = (): void => {
      void writer.write({ catalog: controller.signalCatalog() ?? [], signalPlugins: config.signalPlugins, held: config.heldSignals })
    }
    controller.onCatalogChange(write)
    write()
  }

  /**
   * Check the lock on a timer, refreshing it when due. If another instance now
   * owns it, the two raced for the lock and this one lost, so it stops sending
   * and waits rather than share the state file.
   *
   * An instance that started without the lock keeps trying to take it here.
   * Once it has it, it checks it like any holder.
   */
  private startHeartbeat(lock: InstanceLock, config: ResolvedConfig): void {
    this.lockTimer = setInterval(() => {
      const other = lock.isHeld ? this.checkLock(lock) : this.takeLockLate(lock)
      if (other !== undefined) {
        void this.stepBack(lock, other, config)
      }
    }, LOCK_CHECK_MS)
    this.lockTimer.unref()
  }

  /** Refresh the held lock. Returns the other instance that now owns it. */
  private checkLock(lock: InstanceLock): LockHolder | undefined {
    try {
      return lock.heartbeat()
    } catch (error) {
      this.log.debug(`instance lock heartbeat failed: ${describeError(error)}`)
      return undefined
    }
  }

  /** Take the lock this instance started without. Returns the live instance that holds it instead. */
  private takeLockLate(lock: InstanceLock): LockHolder | undefined {
    let result: LockResult
    try {
      result = lock.acquire()
    } catch (error) {
      this.log.debug(`instance lock could not be checked (${describeError(error)}); still running without it`)
      return undefined
    }
    if (!result.held) {
      return result.holder
    }
    this.log.info('instance lock taken')
    return undefined
  }

  /** Stop the controller and wait for the lock, leaving the state file to the other instance. */
  private async stepBack(lock: InstanceLock, other: LockHolder, config: ResolvedConfig): Promise<void> {
    clearInterval(this.lockTimer)
    this.lockTimer = undefined
    this.log.error(`another homebridge-pagerduty instance (${describeHolder(other)}) took this storage directory's lock. `
      + 'This one stops sending and waits, so the two do not overwrite each other\'s state')
    this.stopDiagnostics()
    const controller = this.controller
    this.controller = undefined
    await controller?.stop({ yieldState: true })
    await this.schemaWriter?.flush()
    this.schemaWriter = undefined
    this.waitForLock(lock, config)
  }

  private async stop(): Promise<void> {
    clearInterval(this.lockTimer)
    this.lockTimer = undefined
    this.stopDiagnostics()
    for (const handler of this.handlers.values()) {
      handler.stop()
    }
    this.handlers.clear()
    // Cleared first, so a write that still arrives is refused, not dropped.
    const controller = this.controller
    this.controller = undefined
    await controller?.stop()
    await this.schemaWriter?.flush()
    this.lock?.release()
  }

  /** Keep cached accessories registered, answering No Response. */
  private keepRestoredUnavailable(): void {
    for (const accessory of this.restored.values()) {
      this.keepUnavailable(accessory)
    }
    if (this.restored.size > 0) {
      this.log.warn(`${this.restored.size} cached accessory(ies) inactive`)
    }
  }

  /**
   * Bring the registered accessory set in line with configuration.
   *
   * Held accessories are neither adopted nor removed: they stay registered and
   * answer No Response until the entry is fixed.
   *
   * Returns which accessories were created and which were renamed, for the
   * startup report.
   */
  private syncAccessories(
    resolved: readonly ResolvedAccessory[],
    config: ResolvedConfig,
  ): AccessoryChanges {
    const wanted = new Map(resolved.map((accessory) => [this.uuidFor(accessory), accessory]))
    const stale: PlatformAccessory[] = []
    for (const [uuid, accessory] of this.restored) {
      if (wanted.has(uuid)) {
        continue
      }
      const context = parseAccessoryContext(accessory.context)
      if (context === undefined ? holdsAnything(config) : isHeld(context, config)) {
        this.keepUnavailable(accessory)
        continue
      }
      this.log.info(`removing ${forLog(accessory.displayName)}`)
      stale.push(accessory)
    }
    for (const accessory of stale) {
      this.restored.delete(accessory.UUID)
    }
    if (stale.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale)
    }
    const created: PlatformAccessory[] = []
    const changes = { created: new Set<ResolvedAccessory>(), renamed: new Map<ResolvedAccessory, string>() }
    for (const [uuid, accessory] of wanted) {
      const existing = this.restored.get(uuid)
      const platformAccessory = existing ?? new this.api.platformAccessory(accessory.name, uuid)
      const oldName = this.adopt(platformAccessory, accessory)
      if (existing === undefined) {
        created.push(platformAccessory)
        changes.created.add(accessory)
      } else if (oldName !== undefined) {
        changes.renamed.set(accessory, oldName)
      }
    }
    if (created.length > 0) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, created)
    }
    return changes
  }

  /** Returns the previous name when the accessory had to be renamed. */
  private adopt(accessory: PlatformAccessory, resolved: ResolvedAccessory): string | undefined {
    const context = bindAccessoryContext(accessory, resolved)
    const oldName = accessory.displayName
    const isRenamed = oldName !== resolved.name
    if (isRenamed) {
      // Assigning `displayName` only changes the wrapper. Homebridge publishes
      // and restores the HAP accessory's name, so a cached tile keeps the old
      // one until `updateDisplayName` writes both.
      accessory.updateDisplayName(resolved.name)
    }
    this.restored.set(accessory.UUID, accessory)
    this.attachHandler(accessory, context, false)
    return isRenamed ? oldName : undefined
  }

  /** Make a cached accessory answer No Response, without touching its identity. */
  private keepUnavailable(accessory: PlatformAccessory): void {
    const context = parseAccessoryContext(accessory.context)
    if (context === undefined) {
      refuseUnidentified(this, accessory)
    } else {
      this.attachHandler(accessory, context, true)
    }
  }

  private attachHandler(accessory: PlatformAccessory, context: AccessoryContext, unavailable: boolean): void {
    const init: AccessoryInit = {
      host: this,
      accessory,
      displayName: accessory.displayName,
      model: MODELS[context.kind],
      serialNumber: context.serialNumber,
      unavailable,
    }
    const handler = createHandler(init, context)
    this.handlers.get(accessory.UUID)?.stop()
    this.handlers.set(accessory.UUID, handler)
  }

  /** Seeded from the identity key alone: alert id plus severity, never a name. */
  private uuidFor(accessory: ResolvedAccessory): string {
    return this.api.hap.uuid.generate(`${UUID_PREFIX}${accessoryIdentityKey(accessory)}`)
  }

  private refreshAll(): void {
    for (const handler of this.handlers.values()) {
      try {
        handler.refresh()
      } catch (error) {
        this.log.debug(`${forLog(handler.displayName)}: refresh failed: ${describeError(error)}`)
      }
    }
  }

  // --- AccessoryHost --------------------------------------------------------------

  isLevelOn(alertId: string, severity: Severity): boolean {
    return this.requireController().isLevelOn(alertId, severity)
  }

  setLevel(alertId: string, severity: Severity, on: boolean): void {
    this.requireController().setLevel(alertId, severity, on)
  }

  isSignalSwitchOn(signal: SignalRef): boolean {
    return this.requireController().isSignalSwitchOn(signal)
  }

  setSignalSwitch(signal: SignalRef, on: boolean): void {
    this.requireController().setSignalSwitch(signal, on)
  }

  isMaintenanceOn(): boolean {
    return this.requireController().isMaintenanceOn()
  }

  setMaintenance(on: boolean): void {
    this.requireController().setMaintenance(on)
  }

  isDeliveryFault(): boolean {
    return this.requireController().isDeliveryFault()
  }

  /**
   * The running controller. While this instance stops or steps back there is
   * none, and the switches still have their usual handlers for a moment.
   */
  private requireController(): AlertController {
    if (this.controller === undefined) {
      throw noResponse(this.api)
    }
    return this.controller
  }

  // --- Diagnostics -----------------------------------------------------------------

  private gauges(): DeliveryGauges {
    return this.controller?.gauges() ?? {
      openAlerts: 0, pending: 0, heldByMaintenance: 0, damped: 0, rejected: 0, deliveryFault: false, storeOk: null, outage: false,
      stateWritable: true,
    }
  }

  private startDiagnostics(): void {
    const seconds = this.config?.options.diagnosticsInterval ?? 0
    const diagnostics = this.diagnostics
    if (seconds <= 0 || this.diagnosticsTimer !== undefined || diagnostics === undefined) {
      return
    }
    const report = diagnostics.snapshot('diagnostics.start', this.gauges())
    this.emitDiagnostic('info', report)
    this.lastDiagnosticsHealth = report.lifecycle.health
    this.diagnosticsTimer = setInterval(() => this.diagnosticsHeartbeat(), seconds * 1_000)
    this.diagnosticsTimer.unref()
  }

  private stopDiagnostics(): void {
    if (this.diagnosticsTimer === undefined || this.diagnostics === undefined) {
      return
    }
    this.emitDiagnostic('info', this.diagnostics.snapshot('diagnostics.stop', this.gauges()))
    clearInterval(this.diagnosticsTimer)
    this.diagnosticsTimer = undefined
  }

  private diagnosticsHeartbeat(): void {
    if (this.diagnostics === undefined) {
      return
    }
    try {
      const report = this.diagnostics.buildHeartbeat(this.gauges())
      this.emitDiagnostic('info', report)
      const health = report.lifecycle.health
      if (this.lastDiagnosticsHealth !== null && health !== this.lastDiagnosticsHealth) {
        const isDegraded = health === 'degraded'
        this.emitDiagnostic(isDegraded ? 'warn' : 'info', {
          ...report,
          msg: isDegraded ? 'health.degraded' : 'health.recovered',
        }, true)
      }
      this.lastDiagnosticsHealth = health
    } catch (error) {
      this.log.debug(`diagnostics heartbeat failed: ${describeError(error)}`)
    }
  }

  private emitDiagnostic(level: 'info' | 'warn', report: DiagnosticsSnapshot, concise = false): void {
    this.log[level](concise ? formatHealthTransitionLine(report) : formatDiagnosticLine(report))
    if (this.config?.options.structuredLogs === true) {
      this.log[level](JSON.stringify(report))
    }
  }
}

/** `pid 1234`, or `pid 1234 on other-host` when the owner is on another host. */
function describeHolder(holder: LockHolder): string {
  return holder.host === undefined || holder.host === hostname()
    ? `pid ${holder.pid}`
    : `pid ${holder.pid} on ${forLog(holder.host)}`
}

/** True for an accessory of something held: an alert, a signal or the maintenance switch. */
function isHeld(context: AccessoryContext, config: ResolvedConfig): boolean {
  if (context.kind === 'maintenance') {
    return config.heldMaintenance
  }
  if (context.alertId !== undefined) {
    return isAlertHeld(config, context.alertId)
  }
  return context.signal !== undefined && isSwitchAccessoryKept(config, signalRefKey(context.signal))
}

/** True while {@link isHeld} could be true for some accessory. */
function holdsAnything(config: ResolvedConfig): boolean {
  const { all, plugins, switches } = config.heldSignals
  return config.heldMaintenance || config.holdsUnlistedAlerts || all
    || [config.heldAlertIds, plugins, switches.plugins, switches.signals, signalSwitchesPastCap(config)].some((held) => held.length > 0)
}

/** `parseAccessoryContext` guarantees the identity fields for its kind. */
function createHandler(init: AccessoryInit, context: AccessoryContext): BaseAccessory {
  if (context.kind === 'alert' && context.alertId !== undefined && context.severity !== undefined) {
    return new AlertSwitch({ ...init, alertId: context.alertId, severity: context.severity })
  }
  if (context.kind === 'signal' && context.signal !== undefined) {
    return new SignalSwitch({ ...init, signal: context.signal })
  }
  return context.kind === 'maintenance' ? new MaintenanceSwitch(init) : new DeliverySensor(init)
}
