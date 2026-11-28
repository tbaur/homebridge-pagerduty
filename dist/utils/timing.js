"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The sender's backoff: how long to wait, and a wait that
 * shutdown can cut short.
 *
 * A backoff timer is always cleared on shutdown rather than merely
 * unreferenced, so Homebridge stops at once instead of sitting out a delay
 * that no longer matters.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.interruptibleSleep = interruptibleSleep;
exports.backoffDelayMs = backoffDelayMs;
/**
 * Wait, but allow the wait to be cut short.
 *
 * The timer is cleared on interruption, so nothing is left holding the event
 * loop open once the delay is no longer wanted.
 */
function interruptibleSleep(ms) {
    let cancel = () => { };
    const promise = new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.max(0, ms));
        cancel = () => {
            clearTimeout(timer);
            resolve();
        };
    });
    return { promise, interrupt: () => cancel() };
}
/**
 * Exponential backoff with full jitter.
 *
 * Full jitter rather than a fixed delay, and not only to be tidy: this plugin
 * talks to a vendor's shared cloud, so every installation that loses its
 * connection at the same moment (a regional outage, a certificate rotation)
 * would otherwise retry in lockstep and arrive as one burst the moment the
 * service came back. Randomising over the whole window, not around it,
 * is what spreads a fleet out.
 *
 * The exponent is capped before it is applied so that a long outage cannot turn
 * the shift into an overflow.
 */
function backoffDelayMs(input) {
    const { attempt, baseMs, maxMs, random = Math.random } = input;
    const exponent = Math.min(Math.max(attempt - 1, 0), 16);
    const ceiling = Math.min(maxMs, baseMs * 2 ** exponent);
    return Math.round(ceiling * random());
}
