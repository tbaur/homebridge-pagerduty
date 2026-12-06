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

import { type Dirent, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
