"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.DeliveryHealth = void 0;
const settings_1 = require("../settings");
/** Tracks how long each sendable gap has existed. */
class DeliveryHealth {
    gapSince = new Map();
    /** Causes the last run ended with, each until it is seen to be over. */
    carried = new Set();
    /** Keep the causes that had the sensor open when the last run ended. Call before the first plan. */
    carryOver(causes) {
        for (const cause of causes) {
            this.carried.add(cause);
        }
    }
    /** Fold in the latest plan. Call after every reconcile. */
    observe(plan, now) {
        const sendable = new Set(plan.sendable.map((action) => action.key));
        for (const key of this.gapSince.keys()) {
            if (!sendable.has(key)) {
                this.gapSince.delete(key);
            }
        }
        for (const key of sendable) {
            if (!this.gapSince.has(key)) {
                this.gapSince.set(key, now);
            }
        }
        if (this.gapSince.size === 0) {
            this.carried.delete('stalled');
        }
    }
    /** Why the sensor is open. Empty when it should be closed. */
    causes(input) {
        const causes = [];
        if (input.plan.rejected.length > 0) {
            causes.push('rejected');
        }
        if (input.storeUnreadableSince === null) {
            this.carried.delete('store');
        }
        else if (this.carried.has('store') || input.now - input.storeUnreadableSince >= settings_1.SIGNAL_STORE_FAULT_AFTER_MS) {
            causes.push('store');
        }
        const gaps = [...this.gapSince.values()];
        if (gaps.some((since) => this.carried.has('stalled') || input.now - since >= settings_1.DELIVERY_FAULT_AFTER_MS)) {
            causes.push('stalled');
        }
        return causes;
    }
}
exports.DeliveryHealth = DeliveryHealth;
