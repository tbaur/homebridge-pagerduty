/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Time that a correction of the clock does not change.
 */
/**
 * Milliseconds since the host booted. It goes on across a restart of
 * Homebridge, and {@link readBootId} says whether it is still the same boot.
 */
export declare function steadyNow(): number;
/**
 * Which boot of the host this is, or undefined where the host does not say.
 *
 * Only Linux says. That is where it matters: a board with no clock chip starts
 * with the wrong time, and those boards run Linux.
 */
export declare function readBootId(path?: string): string | undefined;
