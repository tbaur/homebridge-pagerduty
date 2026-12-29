"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Reading the signal store.
 *
 * `node:sqlite` is loaded only once the store file exists, so a user with no
 * plugin that writes signals never loads it (or sees its ExperimentalWarning on
 * Node 22). `DatabaseSync` is synchronous, so every call here blocks the bridge
 * process; the busy timeout is short and a busy store skips the poll.
 *
 * Rules this file enforces:
 * - The allowlist is applied in the query, so rows from other writers can never
 *   push allowed rows past the read cap.
 * - Rows from plugins that are not allowed are read only as names and text for
 *   the settings screen, never as signals.
 * - A read error is never a clear. Missing, busy and corrupt all report
 *   `unavailable`, and the caller keeps the last rows it saw.
 * - Each poll `stat`s the file. A new device or inode number means the file was
 *   replaced, and an old connection would keep reading the deleted one.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.SignalReader = void 0;
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const settings_1 = require("../settings");
const errors_1 = require("../utils/errors");
const private_mode_1 = require("../utils/private-mode");
const schema_1 = require("./schema");
function loadNodeSqlite() {
    return process.getBuiltinModule('node:sqlite');
}
/** Polls the signal store for allowlisted rows. */
class SignalReader {
    options;
    connection;
    sqlite;
    constructor(options) {
        this.options = options;
    }
    /**
     * Create the store if needed and open it, so writers usually find it ready.
     *
     * The file is created with owner-only mode before SQLite touches it, because
     * SQLite gives the `-wal` and `-shm` files the main file's mode.
     */
    create() {
        (0, node_fs_1.mkdirSync)((0, node_path_1.dirname)(this.options.path), { recursive: true, mode: settings_1.PRIVATE_DIR_MODE });
        (0, node_fs_1.closeSync)((0, node_fs_1.openSync)(this.options.path, 'a', settings_1.PRIVATE_FILE_MODE));
        this.reopen();
    }
    /** Read the allowlisted rows if anything changed since the last poll. */
    poll() {
        let stats;
        try {
            stats = (0, node_fs_1.statSync)(this.options.path);
        }
        catch (error) {
            this.close();
            return { kind: 'unavailable', reason: (0, errors_1.errorCode)(error) === 'ENOENT' ? 'missing' : (0, errors_1.describeError)(error) };
        }
        try {
            if (this.connection === undefined || this.connection.dev !== stats.dev || this.connection.ino !== stats.ino) {
                this.reopen();
            }
            return this.read(this.requireConnection());
        }
        catch (error) {
            if (!isBusy(error)) {
                this.close();
            }
            return { kind: 'unavailable', reason: isBusy(error) ? 'busy' : (0, errors_1.describeError)(error) };
        }
    }
    /** Close the connection. Safe to call twice. */
    close() {
        const connection = this.connection;
        this.connection = undefined;
        try {
            connection?.db.close();
        }
        catch (error) {
            this.options.log.debug(`signal store close failed: ${(0, errors_1.describeError)(error)}`);
        }
    }
    requireConnection() {
        if (this.connection === undefined) {
            throw new Error('signal store is not open');
        }
        return this.connection;
    }
    reopen() {
        this.close();
        this.sqlite ??= (this.options.loadSqlite ?? loadNodeSqlite)();
        const db = new this.sqlite.DatabaseSync(this.options.path);
        try {
            // Set explicitly: the constructor's `timeout` option only exists from
            // Node 22.16, and the floor is 22.13.
            db.exec(`PRAGMA busy_timeout = ${settings_1.READER_BUSY_TIMEOUT_MS}`);
            db.exec(schema_1.SIGNAL_SCHEMA_SQL);
            this.tightenModes();
            const stats = (0, node_fs_1.statSync)(this.options.path);
            this.connection = {
                db,
                dev: stats.dev,
                ino: stats.ino,
                store: storeFile(stats),
                rows: this.prepareRows(db),
                catalog: db.prepare('SELECT plugin, signal, severity, summary FROM signals WHERE plugin <> ? '
                    + `ORDER BY plugin, signal LIMIT ${settings_1.MAX_CATALOG_SCAN_ROWS}`),
                dataVersion: db.prepare('PRAGMA data_version'),
                lastDataVersion: undefined,
            };
        }
        catch (error) {
            db.close();
            throw error;
        }
    }
    /**
     * The allowlisted rows, newest first, one past the cap.
     *
     * Integers are read as `bigint`. Without that, `node:sqlite` throws on any
     * value above 2^53, so one row with `updated_at` in nanoseconds would fail
     * every poll and freeze every plugin's signals. `validateRow` converts.
     */
    prepareRows(db) {
        if (this.options.allowed.length === 0) {
            return undefined;
        }
        const placeholders = this.options.allowed.map(() => '?').join(', ');
        const rows = db.prepare('SELECT plugin, signal, active, severity, summary, updated_at FROM signals '
            + `WHERE plugin IN (${placeholders}) ORDER BY updated_at DESC LIMIT ${settings_1.MAX_SIGNAL_ROWS + 1}`);
        rows.setReadBigInts(true);
        return rows;
    }
    read(connection) {
        const version = Number(connection.dataVersion.get()?.data_version);
        if (connection.lastDataVersion !== undefined && version === connection.lastDataVersion) {
            return { kind: 'unchanged' };
        }
        const raw = (connection.rows?.all(...this.options.allowed) ?? []);
        const rows = [];
        let invalidRows = 0;
        for (const entry of raw.slice(0, settings_1.MAX_SIGNAL_ROWS)) {
            const row = (0, schema_1.validateRow)(entry);
            if (row === undefined) {
                invalidRows += 1;
            }
            else {
                rows.push(row);
            }
        }
        const catalog = connection.catalog.all(settings_1.PLUGIN_NAME)
            .map(schema_1.validateCatalogEntry)
            .filter((entry) => entry !== undefined)
            .slice(0, settings_1.MAX_CATALOG_ROWS);
        connection.lastDataVersion = version;
        return { kind: 'rows', rows, complete: raw.length <= settings_1.MAX_SIGNAL_ROWS, catalog, invalidRows, store: connection.store };
    }
    /**
     * Owner-only on POSIX systems: the store's folder, the main file and
     * SQLite's two side files, which exist only while a connection is open.
     * Only the store's own folder: its parent is the state store's to tighten.
     */
    tightenModes() {
        const platform = this.options.platform ?? process.platform;
        const paths = [
            [(0, node_path_1.dirname)(this.options.path), settings_1.PRIVATE_DIR_MODE],
            ...[this.options.path, `${this.options.path}-wal`, `${this.options.path}-shm`].map((file) => [file, settings_1.PRIVATE_FILE_MODE]),
        ];
        for (const [path, mode] of paths) {
            try {
                if ((0, private_mode_1.tightenToOwner)(path, mode, platform) === 'tightened') {
                    this.options.log.info(`tightened ${path} to owner-only`);
                }
            }
            catch (error) {
                this.options.log.debug(`could not tighten ${path}: ${(0, errors_1.describeError)(error)}`);
            }
        }
    }
}
exports.SignalReader = SignalReader;
/** A creation time equal to the change time is what Node reports when the file system keeps none. */
function storeFile(stats) {
    const isKept = stats.birthtimeMs > 0 && stats.birthtimeMs !== stats.ctimeMs;
    return { ino: stats.ino, bornAt: isKept ? stats.birthtimeMs : null };
}
function isBusy(error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error?.errcode;
    return code === 5 || code === 6 || /database is (?:locked|busy)/i.test(message);
}
