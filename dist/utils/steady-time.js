"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Time that a correction of the clock does not change.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.steadyNow = steadyNow;
exports.readBootId = readBootId;
const node_fs_1 = require("node:fs");
const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';
/**
 * Milliseconds since the host booted. It goes on across a restart of
 * Homebridge, and {@link readBootId} says whether it is still the same boot.
 */
function steadyNow() {
    return Number(process.hrtime.bigint()) / 1e6;
}
/**
 * Which boot of the host this is, or undefined where the host does not say.
 *
 * Only Linux says. That is where it matters: a board with no clock chip starts
 * with the wrong time, and those boards run Linux.
 */
function readBootId(path = BOOT_ID_PATH) {
    try {
        const id = (0, node_fs_1.readFileSync)(path, 'utf8').trim();
        return id.length > 0 ? id : undefined;
    }
    catch {
        // Not Linux, or not readable here. Every caller works without it.
        return undefined;
    }
}
