import { afterEach, expect, it, vi } from 'vitest'
import { log } from './logger.js'
import { safely } from './safely.js'

afterEach(() => {
  vi.restoreAllMocks()
})

it('runs with what it is called with, and keeps an error in, telling of the first', () => {
  const error = vi.spyOn(log, 'error').mockImplementation(() => {})
  const run = vi.fn((_a: number, _b: string) => {
    throw new Error('boom')
  })
  const safe = safely('Trying', run)
  safe(1, 'a')
  safe(2, 'b')

  expect(run.mock.calls).toEqual([
    [1, 'a'],
    [2, 'b'],
  ])
  expect(error).toHaveBeenCalledExactlyOnceWith('Trying failed:', new Error('boom'))
})
