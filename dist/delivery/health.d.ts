/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview When the delivery sensor opens.
 *
 * The sensor answers one question: is a page failing to go out? It opens when
 * any of these is true and closes when none is. A rejection on its own is
 * logged separately from a stall or an unreadable store, because other alerts
 * still send:
 *
 * - A *sendable* gap has lasted {@link DELIVERY_FAULT_AFTER_MS}. Held by
 *   maintenance or rejected does not count as sendable, so maintenance never
 *   opens the sensor on its own.
 * - A rejection is outstanding.
 * - The signal store has been unreadable for {@link SIGNAL_STORE_FAULT_AFTER_MS}.
 *
 * A stall or an unreadable store that had already opened it is carried over a
 * restart, so the sensor does not report that pages go out before one has.
 *
 * What it cannot see: a revoked or deleted integration key still gets a `2xx`
 * from PagerDuty, so it looks like successful delivery.
 */
import type { LastingCause } from '../state/model';
import type { Plan } from '../state/reconcile';
/** Why the delivery sensor is open. `rejected` alone means other alerts still send. */
export type DeliveryFaultCause = 'rejected' | LastingCause;
/** Tracks how long each sendable gap has existed. */
export declare class DeliveryHealth {
    private readonly gapSince;
    /** Causes the last run ended with, each until it is seen to be over. */
    private readonly carried;
    /** Keep the causes that had the sensor open when the last run ended. Call before the first plan. */
    carryOver(causes: readonly LastingCause[]): void;
    /** Fold in the latest plan. Call after every reconcile. */
    observe(plan: Plan, now: number): void;
    /** Why the sensor is open. Empty when it should be closed. */
    causes(input: {
        plan: Plan;
        now: number;
        storeUnreadableSince: number | null;
    }): DeliveryFaultCause[];
}
