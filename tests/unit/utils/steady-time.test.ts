/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readBootId, steadyNow } from '../../../src/utils/steady-time'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pd-boot-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('readBootId', () => {
  it('reads the id without its newline', () => {
    const path = join(dir, 'boot_id')
    writeFileSync(path, '00000000-0000-0000-0000-000000000001\n')

    expect(readBootId(path)).toBe('00000000-0000-0000-0000-000000000001')
  })

  it('is undefined where the host does not say, or says nothing', () => {
    const empty = join(dir, 'empty')
    writeFileSync(empty, '\n')

    expect(readBootId(join(dir, 'missing'))).toBeUndefined()
    expect(readBootId(empty)).toBeUndefined()
  })
})

describe('steadyNow', () => {
  it('counts the time that passes, and ignores a correction of the clock', () => {
    jest.useFakeTimers({ now: 1_000_000 })
    try {
      const before = steadyNow()
      jest.setSystemTime(9_000_000)
      jest.advanceTimersByTime(1_500)

      expect(steadyNow() - before).toBe(1_500)
    } finally {
      jest.useRealTimers()
    }
  })
})
