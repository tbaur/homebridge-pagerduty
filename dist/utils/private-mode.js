"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Owner-only modes for the plugin's own folders and files.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.tightenToOwner = tightenToOwner;
const node_fs_1 = require("node:fs");
const errors_1 = require("./errors");
/**
 * Set `mode` on a path that other users can reach, on POSIX. Creating a path
 * with an owner-only mode does nothing for one that already exists, so this
 * covers a folder or file made earlier with a looser mode.
 *
 * Returns `tightened` when it changed the mode, and `unchanged` when the mode
 * was already owner-only, the path does not exist, or the platform is Windows.
 * Throws any other file system error, for the caller to log.
 */
function tightenToOwner(path, mode, platform = process.platform) {
    if (platform === 'win32') {
        return 'unchanged';
    }
    let current;
    try {
        current = (0, node_fs_1.statSync)(path).mode;
    }
    catch (error) {
        if ((0, errors_1.errorCode)(error) === 'ENOENT') {
            return 'unchanged';
        }
        throw error;
    }
    if ((current & 0o077) === 0) {
        return 'unchanged';
    }
    (0, node_fs_1.chmodSync)(path, mode);
    return 'tightened';
}
