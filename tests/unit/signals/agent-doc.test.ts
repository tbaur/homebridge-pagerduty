/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * docs/SIGNALS-AGENT.md is handed to coding agents, who copy its module into
 * other plugins unchanged. These tests compile that module and run it against
 * this plugin's reader, so the published code cannot drift from the store.
 *
 * Copies already in other plugins cannot be updated from here. Every revision
 * of the module ever published is frozen in
 * tests/fixtures/signal-modules/<identifier>/r<N>.ts.txt, and each one runs
 * through the same suite for as long as this version reads its identifier.
 * The suite asserts only what revision 1 already does, so a later revision
 * may fix a revision 1 bug without the suite holding the old copies to the fix.
 */

import { chmodSync, type Dirent, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as ts from 'typescript'

import { DATA_DIR_NAME, SIGNAL_INTERFACE_ID, SIGNAL_STORE_FILE_NAME } from '../../../src/settings'
import { SignalReader } from '../../../src/signals/reader'
import { SIGNAL_SCHEMA_SQL } from '../../../src/signals/schema'
import { fakeLogger } from '../../helpers/hap'

/** The severities in the table definition of the published interface. */
const SEVERITIES = ['info', 'warning', 'error', 'critical'] as const

interface SignalState {
  active: boolean
  severity: (typeof SEVERITIES)[number]
  summary: string
}

interface Writer {
  write(signal: string, state: SignalState): void
  close(): void
}

interface AgentModule {
  PagerDutySignals: new (options: { plugin: string; storagePath: string; log: { warn(message: string): void } }) => Writer
}

/** One frozen revision of the published module. */
interface Revision {
  identifier: string
  revision: number
  file: string
}

/** The identifiers this version reads. List each one when the reader reads several. */
const READ_IDENTIFIERS = [SIGNAL_INTERFACE_ID]

const PLUGIN = 'homebridge-example'
const DOC = readFileSync(join(__dirname, '..', '..', '..', 'docs', 'SIGNALS-AGENT.md'), 'utf8')
const MODULE_SOURCE = /## Module to copy\n\n```ts\n([\s\S]*?)```/.exec(DOC)?.[1] ?? ''
const MODULES_DIR = join(__dirname, '..', '..', 'fixtures', 'signal-modules')
const REVISION_FILE = /^r([1-9][0-9]*)\.ts\.txt$/
const MODULE_ENTRIES = listEntries(MODULES_DIR)
const IDENTIFIERS = MODULE_ENTRIES.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
const REVISIONS = IDENTIFIERS.flatMap(revisionsOf)

/** A directory's entries, without hidden files such as the .DS_Store that Finder leaves. */
function listEntries(path: string): Dirent[] {
  return readdirSync(path, { withFileTypes: true }).filter((entry) => !entry.name.startsWith('.'))
}

/** The revision files of an identifier, oldest first. Other files are left to the layout test. */
function revisionsOf(identifier: string): Revision[] {
  return listEntries(join(MODULES_DIR, identifier))
    .flatMap(({ name: file }) => {
      const match = REVISION_FILE.exec(file)
      return match === null ? [] : [{ identifier, revision: Number(match[1]), file }]
    })
    .sort((a, b) => a.revision - b.revision)
}

function revisionSource({ identifier, file }: Revision): string {
  return readFileSync(join(MODULES_DIR, identifier, file), 'utf8')
}

/**
 * Compile under the settings that a strict TypeScript plugin uses. Emits even
 * when there are errors, and leaves loading to the caller, so a module that
 * fails to load still reports its diagnostics.
 */
function compileModule(source: string, outDir: string): { diagnostics: string[]; modulePath: string } {
  const sourcePath = join(outDir, 'pagerduty-signals.ts')
  writeFileSync(sourcePath, source)
  const program = ts.createProgram([sourcePath], {
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    types: ['node'],
    typeRoots: [join(__dirname, '..', '..', '..', 'node_modules', '@types')],
    outDir,
  })
  const diagnostics = ts.getPreEmitDiagnostics(program).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
  program.emit()
  return { diagnostics, modulePath: join(outDir, 'pagerduty-signals.js') }
}

describe('docs/SIGNALS-AGENT.md', () => {
  it('publishes the schema text verbatim, in the table definition and in the module', () => {
    expect(/```sql\n([\s\S]*?)\n```/.exec(DOC)?.[1]).toBe(SIGNAL_SCHEMA_SQL)
    expect(/const SCHEMA = `([\s\S]*?)`/.exec(MODULE_SOURCE)?.[1]).toBe(SIGNAL_SCHEMA_SQL)
  })

  it('publishes the newest revision for the current interface identifier, unchanged', () => {
    const newest = revisionsOf(SIGNAL_INTERFACE_ID).at(-1)
    expect(newest).toBeDefined()
    expect(MODULE_SOURCE).toContain(`const INTERFACE_ID = '${SIGNAL_INTERFACE_ID}'`)
    expect(MODULE_SOURCE).toBe(revisionSource(newest!))
  })
})

describe('tests/fixtures/signal-modules', () => {
  it('holds only identifier directories', () => {
    expect(MODULE_ENTRIES.filter((entry) => !entry.isDirectory()).map((entry) => entry.name)).toEqual([])
  })

  it('has a directory for each identifier this version reads, and no other', () => {
    expect(IDENTIFIERS).toEqual([...READ_IDENTIFIERS].sort())
  })

  it.each(IDENTIFIERS)('keeps every revision of %s as a file, numbered from r1 with no gaps', (identifier) => {
    const entries = listEntries(join(MODULES_DIR, identifier))
      .map((entry) => (entry.isFile() ? entry.name : `${entry.name}/`))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    const expected = Array.from({ length: Math.max(entries.length, 1) }, (_, index) => `r${index + 1}.ts.txt`)
    expect(entries).toEqual(expected)
  })
})

describe.each(REVISIONS)('the module published as $identifier revision $revision', (revision) => {
  const { identifier } = revision
  let buildDir: string
  let compiled: ReturnType<typeof compileModule>
  let loaded: AgentModule | undefined
  let storagePath: string
  let warnings: string[]

  beforeAll(() => {
    buildDir = mkdtempSync(join(tmpdir(), 'pd-signal-module-'))
    compiled = compileModule(revisionSource(revision), buildDir)
  })

  afterAll(() => {
    rmSync(buildDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    storagePath = mkdtempSync(join(tmpdir(), 'pd-signal-storage-'))
    warnings = []
  })

  afterEach(() => {
    rmSync(storagePath, { recursive: true, force: true })
  })

  function storeDir(): string {
    return join(storagePath, DATA_DIR_NAME, identifier)
  }

  function newWriter(): Writer {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- loads a module this test compiled at run time
    loaded ??= require(compiled.modulePath) as AgentModule
    return new loaded.PagerDutySignals({ plugin: PLUGIN, storagePath, log: { warn: (message) => warnings.push(message) } })
  }

  function newReader(): SignalReader {
    return new SignalReader({ path: join(storeDir(), SIGNAL_STORE_FILE_NAME), allowed: [PLUGIN], log: fakeLogger() })
  }

  /** One poll, as rows sorted by signal. Throws when the store could not be read. */
  function poll(reader: SignalReader) {
    const result = reader.poll()
    if (result.kind !== 'rows') {
      throw new Error(`expected rows, got ${JSON.stringify(result)}`)
    }
    return {
      complete: result.complete,
      invalidRows: result.invalidRows,
      rows: [...result.rows].sort((a, b) => a.signal.localeCompare(b.signal)),
    }
  }

  /** Read the store once with a fresh reader, as the plugin does at startup. */
  function readStore(): ReturnType<typeof poll> {
    const reader = newReader()
    reader.create()
    try {
      return poll(reader)
    } finally {
      reader.close()
    }
  }

  /** Write one signal with a fresh writer, then close it. */
  function writeOnce(signal: string, state: SignalState): void {
    const writer = newWriter()
    writer.write(signal, state)
    writer.close()
  }

  /** The row a write is read back as. The clock is checked only where the test freezes it. */
  function row(signal: string, state: SignalState) {
    return { plugin: PLUGIN, signal, ...state, updatedAt: expect.any(Number) as number }
  }

  it('compiles under strict settings', () => {
    expect(compiled.diagnostics).toEqual([])
  })

  it('writes active and inactive rows at each severity, stamped in Unix milliseconds', () => {
    const states = SEVERITIES.flatMap((severity): Array<[string, SignalState]> => [
      [`${severity}-on`, { active: true, severity, summary: `${severity} condition started` }],
      [`${severity}-off`, { active: false, severity, summary: `${severity} condition ended` }],
    ])

    const now = Date.UTC(2026, 9, 24, 12, 0, 0, 123)
    jest.useFakeTimers({ now })
    try {
      const writer = newWriter()
      for (const [signal, state] of states) {
        writer.write(signal, state)
      }
      writer.close()
    } finally {
      jest.useRealTimers()
    }

    expect(readStore()).toEqual({
      complete: true,
      invalidRows: 0,
      rows: states
        .map(([signal, state]) => ({ ...row(signal, state), updatedAt: now }))
        .sort((a, b) => a.signal.localeCompare(b.signal)),
    })
    expect(warnings).toEqual([])
  })

  it('writes a newline in the summary that is read as a space', () => {
    writeOnce('hub-offline', { active: true, severity: 'warning', summary: 'Hub is\noffline' })

    expect(readStore().rows).toEqual([row('hub-offline', { active: true, severity: 'warning', summary: 'Hub is offline' })])
    expect(warnings).toEqual([])
  })

  it('keeps a 1024-character ASCII summary whole', () => {
    const summary = 'Sump level 0123456789 abcdefghijklmnopqrstuvwxyz. '.repeat(30).slice(0, 1024)
    expect(summary).toHaveLength(1024)
    writeOnce('sump-high', { active: true, severity: 'error', summary })

    expect(readStore().rows).toEqual([row('sump-high', { active: true, severity: 'error', summary })])
    expect(warnings).toEqual([])
  })

  it('keeps a summary with emoji whole, at 1024 UTF-16 units', () => {
    const start = '🚨 Leak under the sink 💧 '
    const end = ' 🔥'
    const summary = `${start}${'x'.repeat(1024 - start.length - end.length)}${end}`
    expect(summary).toHaveLength(1024)
    writeOnce('leak', { active: true, severity: 'critical', summary })

    expect(readStore().rows).toEqual([row('leak', { active: true, severity: 'critical', summary })])
    expect(warnings).toEqual([])
  })

  it('writes again after close, and after a restart, to a store the reader holds open', () => {
    const reader = newReader()
    reader.create()
    try {
      expect(poll(reader).rows).toEqual([])

      const writer = newWriter()
      writer.write('leak', { active: true, severity: 'critical', summary: 'Leak detected' })
      expect(poll(reader).rows).toEqual([row('leak', { active: true, severity: 'critical', summary: 'Leak detected' })])

      writer.close()
      writer.write('leak', { active: false, severity: 'critical', summary: 'Leak cleared' })
      writer.close()
      expect(poll(reader).rows).toEqual([row('leak', { active: false, severity: 'critical', summary: 'Leak cleared' })])

      writeOnce('leak', { active: true, severity: 'error', summary: 'Leak detected again' })
      expect(poll(reader).rows).toEqual([row('leak', { active: true, severity: 'error', summary: 'Leak detected again' })])
    } finally {
      reader.close()
    }
    expect(warnings).toEqual([])
  })

  it('creates its folders with mode 0700 and its store with mode 0600', () => {
    writeOnce('sump-high', { active: true, severity: 'error', summary: 'Sump water level is high' })

    expect(statSync(join(storagePath, DATA_DIR_NAME)).mode & 0o777).toBe(0o700)
    expect(statSync(storeDir()).mode & 0o777).toBe(0o700)
    expect(statSync(join(storeDir(), SIGNAL_STORE_FILE_NAME)).mode & 0o777).toBe(0o600)
    expect(warnings).toEqual([])
  })

  it('creates nothing when it is constructed and closed but never written', () => {
    const writer = newWriter()
    writer.close()

    expect(readdirSync(storagePath)).toEqual([])
    expect(warnings).toEqual([])
  })
})

/** What revision 2 added. A later revision keeps all of it. */
interface CurrentWriter extends Writer {
  clearExcept(signals: Iterable<string>): void
}

describe.each(REVISIONS.filter((entry) => entry.revision >= 2))('the fixes published in $identifier revision $revision', (revision) => {
  const { identifier } = revision
  let buildDir: string
  let modulePath: string
  let storagePath: string
  let warnings: string[]

  beforeAll(() => {
    buildDir = mkdtempSync(join(tmpdir(), 'pd-signal-module-'))
    modulePath = compileModule(revisionSource(revision), buildDir).modulePath
  })

  afterAll(() => {
    rmSync(buildDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    storagePath = mkdtempSync(join(tmpdir(), 'pd-signal-storage-'))
    warnings = []
  })

  afterEach(() => {
    jest.useRealTimers()
    rmSync(storagePath, { recursive: true, force: true })
  })

  function storePath(): string {
    return join(storagePath, DATA_DIR_NAME, identifier, SIGNAL_STORE_FILE_NAME)
  }

  function newWriter(): CurrentWriter {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- loads a module this test compiled at run time
    const loaded = require(modulePath) as { PagerDutySignals: new (options: unknown) => CurrentWriter }
    return new loaded.PagerDutySignals({ plugin: PLUGIN, storagePath, log: { warn: (message: string) => warnings.push(message) } })
  }

  /** `<signal> <active> <summary>` for every row, read straight from the file. */
  function rows(): string[] {
    const sqlite = process.getBuiltinModule('node:sqlite')
    const db = new sqlite.DatabaseSync(storePath())
    try {
      return db.prepare('SELECT signal, active, summary FROM signals ORDER BY signal').all()
        .map((row) => `${String(row.signal)} ${String(row.active)} ${String(row.summary)}`)
    } finally {
      db.close()
    }
  }

  it('retries a write that failed while another writer held the store', () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
    const writer = newWriter()
    writer.write('init', { active: false, severity: 'info', summary: 'Started' })
    const sqlite = process.getBuiltinModule('node:sqlite')
    const other = new sqlite.DatabaseSync(storePath())
    other.exec('BEGIN IMMEDIATE')

    writer.write('sump-high', { active: true, severity: 'error', summary: 'Sump water level is high' })
    other.exec('COMMIT')
    other.close()
    expect(rows()).toEqual(['init 0 Started'])
    expect(warnings).toHaveLength(1)

    jest.advanceTimersByTime(5_000)
    writer.close()

    expect(rows()).toEqual(['init 0 Started', 'sump-high 1 Sump water level is high'])
  })

  it('warns once for each signal it cannot write, naming it, and writes the rest', () => {
    const writer = newWriter()
    writer.write('Bad Name', { active: true, severity: 'critical', summary: 'x' })
    writer.write('door', { active: true, severity: 'urgent' as SignalState['severity'], summary: 'Door open' })
    writer.write('Bad Name', { active: true, severity: 'critical', summary: 'x' })
    writer.write('leak', { active: true, severity: 'critical', summary: 'Leak' })
    writer.close()

    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain('"Bad Name"')
    expect(warnings[1]).toContain('door')
    expect(rows()).toEqual(['leak 1 Leak'])
  })

  it('writes the signal name for an empty or missing summary, and never throws', () => {
    const writer = newWriter()
    writer.write('door', { active: true, severity: 'warning', summary: '' })
    expect(() => writer.write('window', { active: true, severity: 'warning' } as SignalState)).not.toThrow()
    expect(() => writer.write('gate', undefined as unknown as SignalState)).not.toThrow()
    expect(() => writer.write(42 as unknown as string, { active: true, severity: 'warning', summary: 'x' })).not.toThrow()
    writer.write('leak', { active: true, severity: 'critical', summary: 'Leak' })
    writer.close()

    expect(rows()).toEqual(['door 1 door', 'leak 1 Leak', 'window 1 window'])
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain('gate')
    expect(warnings[1]).toContain('42')
  })

  it('reads active as revision 1 did, so a truthy value from JavaScript still pages', () => {
    const writer = newWriter()
    writer.write('leak', { active: 1 as unknown as boolean, severity: 'critical', summary: 'Leak' })
    writer.write('door', { active: 0 as unknown as boolean, severity: 'warning', summary: 'Door' })
    writer.close()

    expect(rows()).toEqual(['door 0 Door', 'leak 1 Leak'])
  })

  it('turns itself off with one warning when the plugin name is not a package name, and creates nothing', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- loads a module this test compiled at run time
    const loaded = require(modulePath) as { PagerDutySignals: new (options: unknown) => CurrentWriter }
    const writer = new loaded.PagerDutySignals({ plugin: 'Homebridge-Example', storagePath, log: { warn: (message: string) => warnings.push(message) } })
    writer.write('leak', { active: true, severity: 'critical', summary: 'Leak' })
    writer.write('door', { active: true, severity: 'warning', summary: 'Door' })
    writer.close()

    expect(warnings).toEqual(['PagerDuty signals are off: "Homebridge-Example" is not an npm package name'])
    expect(readdirSync(storagePath)).toEqual([])
  })

  it('retries a clearExcept that could not read the store', () => {
    if (process.platform === 'win32') {
      return
    }
    const before = newWriter()
    before.write('stale.monitor-1', { active: true, severity: 'warning', summary: 'Monitor 1 stale' })
    before.close()
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] })
    chmodSync(storePath(), 0o000)

    const after = newWriter()
    after.clearExcept([])
    chmodSync(storePath(), 0o600)
    expect(rows()).toEqual(['stale.monitor-1 1 Monitor 1 stale'])

    jest.advanceTimersByTime(5_000)
    after.close()

    expect(rows()).toEqual(['stale.monitor-1 0 Monitor 1 stale'])
    expect(warnings).toHaveLength(1)
  })

  it('writes every signal again into a store that was deleted while it ran', () => {
    const writer = newWriter()
    writer.write('leak', { active: true, severity: 'critical', summary: 'Leak' })
    rmSync(join(storagePath, DATA_DIR_NAME), { recursive: true })

    writer.write('door', { active: true, severity: 'warning', summary: 'Door open' })
    writer.close()

    expect(rows()).toEqual(['door 1 Door open', 'leak 1 Leak'])
  })

  it('resolves, after a restart, the signals the plugin no longer owns', () => {
    const before = newWriter()
    before.write('stale.monitor-1', { active: true, severity: 'warning', summary: 'Monitor 1 stale' })
    before.write('stale.monitor-2', { active: true, severity: 'warning', summary: 'Monitor 2 stale' })
    before.close()

    const after = newWriter()
    after.write('stale.monitor-2', { active: true, severity: 'warning', summary: 'Monitor 2 stale' })
    after.clearExcept(['stale.monitor-2', 'auth-failed'])
    after.close()

    expect(rows()).toEqual(['stale.monitor-1 0 Monitor 1 stale', 'stale.monitor-2 1 Monitor 2 stale'])
    expect(warnings).toEqual([])
  })

  it('never creates the store from clearExcept', () => {
    const writer = newWriter()
    writer.clearExcept([])
    writer.close()

    expect(readdirSync(storagePath)).toEqual([])
  })

  it('without node:sqlite, warns once and creates nothing', () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- kept only to be put back, never called unbound
    const original = process.getBuiltinModule
    process.getBuiltinModule = (() => undefined)
    try {
      const writer = newWriter()
      writer.write('leak', { active: true, severity: 'critical', summary: 'Leak' })
      writer.write('door', { active: true, severity: 'warning', summary: 'Door open' })
      writer.close()
    } finally {
      process.getBuiltinModule = original
    }

    expect(warnings).toHaveLength(1)
    expect(readdirSync(storagePath)).toEqual([])
  })
})
