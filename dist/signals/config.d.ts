/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Lookups over the validated `signals` settings.
 */
import type { HeldSignals, ResolvedConfig, ResolvedSignal, SignalRef } from '../types';
type SignalConfig = Pick<ResolvedConfig, 'signalPlugins'>;
/** Nothing held. */
export declare function noHeldSignals(): HeldSignals;
/**
 * True when a signal is held for an invalid entry, by `<plugin>/<signal>`:
 * whether its plugin may page is unknown, so nothing is sent or removed.
 */
export declare function isSignalHeld(config: Pick<ResolvedConfig, 'heldSignals'>, refKey: string): boolean;
/**
 * True when a signal's switch is kept as it was, by `<plugin>/<signal>`. Its
 * accessory stays, answering No Response, and a signal that had a switch keeps
 * following it. Every held signal's switch is held too, and so is one past the
 * cap: checking one more box must not remove a switch that already exists.
 */
export declare function isSwitchHeld(config: Pick<ResolvedConfig, 'heldSignals' | 'signalPlugins'>, refKey: string): boolean;
/** The plugins allowed to page. */
export declare function allowedPlugins(config: SignalConfig): string[];
/**
 * The settings for a signal, or undefined when its plugin may not page.
 *
 * A signal that an allowed plugin starts writing after the user saved the
 * settings screen pages with the defaults, as if every box were left alone.
 */
export declare function signalSettings(config: SignalConfig, ref: SignalRef): ResolvedSignal | undefined;
/** Every signal that asks for a switch, ignoring the cap. */
export declare function requestedSignalSwitches(config: SignalConfig): ResolvedSignal[];
/** The signals that get a switch: those that ask for one, up to the cap. */
export declare function signalSwitches(config: SignalConfig): ResolvedSignal[];
/** The signals that ask for a switch and get none, because of the cap. */
export declare function signalSwitchesPastCap(config: SignalConfig): ResolvedSignal[];
export {};
