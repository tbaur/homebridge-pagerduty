/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { tightenToOwner } from '../../../src/utils/private-mode'

const posix = process.platform === 'win32' ? it.skip : it

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pd-mode-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('tightenToOwner', () => {
  posix('tightens a folder other users can reach, and leaves an owner-only one alone', () => {
    const folder = join(dir, 'homebridge-pagerduty')
    mkdirSync(folder)
    chmodSync(folder, 0o755)

    expect(tightenToOwner(folder, 0o700)).toBe('tightened')
    expect(statSync(folder).mode & 0o777).toBe(0o700)
    expect(tightenToOwner(folder, 0o700)).toBe('unchanged')
  })

  it('leaves a missing path alone', () => {
    expect(tightenToOwner(join(dir, 'missing'), 0o700)).toBe('unchanged')
  })

  it('leaves modes alone on Windows', () => {
    const folder = join(dir, 'open')
    mkdirSync(folder)
    chmodSync(folder, 0o755)

    expect(tightenToOwner(folder, 0o700, 'win32')).toBe('unchanged')
    if (process.platform !== 'win32') {
      expect(statSync(folder).mode & 0o777).toBe(0o755)
    }
  })

  posix('throws a file system error other than a missing path, for the caller to log', () => {
    const file = join(dir, 'file')
    writeFileSync(file, '')

    expect(() => tightenToOwner(join(file, 'below-a-file'), 0o700)).toThrow(expect.objectContaining({ code: 'ENOTDIR' }))
  })
})
