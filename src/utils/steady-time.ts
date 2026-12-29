/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Time that a correction of the clock does not change.
 */

import { readFileSync } from 'node:fs'

const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id'

/**
 * Milliseconds since the host booted. It goes on across a restart of
 * Homebridge, and {@link readBootId} says whether it is still the same boot.
 */
export function steadyNow(): number {
  return Number(process.hrtime.bigint()) / 1e6
}

/**
 * Which boot of the host this is, or undefined where the host does not say.
 *
 * Only Linux says. That is where it matters: a board with no clock chip starts
 * with the wrong time, and those boards run Linux.
 */
export function readBootId(path: string = BOOT_ID_PATH): string | undefined {
  try {
    const id = readFileSync(path, 'utf8').trim()
    return id.length > 0 ? id : undefined
  } catch {
    // Not Linux, or not readable here. Every caller works without it.
    return undefined
  }
}
