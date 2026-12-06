/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Owner-only modes for the plugin's own folders and files.
 */

import { chmodSync, statSync } from 'node:fs'

import { errorCode } from './errors'

/**
 * Set `mode` on a path that other users can reach, on POSIX. Creating a path
 * with an owner-only mode does nothing for one that already exists, so this
 * covers a folder or file made earlier with a looser mode.
 *
 * Returns `tightened` when it changed the mode, and `unchanged` when the mode
 * was already owner-only, the path does not exist, or the platform is Windows.
 * Throws any other file system error, for the caller to log.
 */
export function tightenToOwner(
  path: string,
  mode: number,
  platform: typeof process.platform = process.platform,
): 'tightened' | 'unchanged' {
  if (platform === 'win32') {
    return 'unchanged'
  }
  let current: number
  try {
    current = statSync(path).mode
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return 'unchanged'
    }
    throw error
  }
  if ((current & 0o077) === 0) {
    return 'unchanged'
  }
  chmodSync(path, mode)
  return 'tightened'
}
