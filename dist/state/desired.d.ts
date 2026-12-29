/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Desired state, derived from configuration and persisted state.
 *
 * Pure. Every rule about alerts, levels and signals lives here: an alert is
 * open while any level is on, its severity is the highest level that is on,
 * and a signal follows its switch when it has one and its row when it does not.
 */
import type { ResolvedConfig } from '../types';
import type { DesiredTarget, PersistedState } from './model';
/** Every target that should exist, by target key. Absent means "should be closed". */
export declare function computeDesired(config: ResolvedConfig, state: PersistedState): Map<string, DesiredTarget>;
/**
 * True when an alert is held for an invalid entry, by its id: its own entry,
 * or, while an entry cannot be identified, any alert that config does not list,
 * because that entry may be this alert.
 */
export declare function isAlertHeld(config: Pick<ResolvedConfig, 'alerts' | 'heldAlertIds' | 'holdsUnlistedAlerts'>, id: string): boolean;
/** Every held alert that config names, that state has a switch or timer for, or that may be open. */
export declare function allHeldAlertIds(config: ResolvedConfig, state: PersistedState): Set<string>;
