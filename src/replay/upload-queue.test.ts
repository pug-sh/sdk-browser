import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GrpcCode, RpcError } from '../rpc.js'
import { createUploadQueue } from './upload-queue.js'

const chunk = (id: number, size = 1): Uint8Array<ArrayBuffer> => new Uint8Array(size).fill(id)
const unavailable = () => new RpcError('down', GrpcCode.Unavailable)

let leaving: { bytes: number }
let settle: { resolve: () => void; reject: (err: unknown) => void }[]
let onRetry: ReturnType<typeof vi.fn<(reason: unknown) => void>>
let onGiveUp: ReturnType<typeof vi.fn<(reason: unknown, isOrdinary: boolean) => void>>
const upload = vi.fn(
  (_body: Uint8Array<ArrayBuffer>, _keepalive: boolean) =>
    new Promise<void>((resolve, reject) => {
      settle.push({ resolve, reject })
    }),
)
const sent = () => upload.mock.calls.map(([body, keepalive]) => (keepalive ? `${body[0]} keepalive` : `${body[0]}`))
const settled = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => {
  vi.useFakeTimers()
  upload.mockReset()
  settle = []
  leaving = { bytes: 0 }
  onGiveUp = vi.fn()
  onRetry = vi.fn()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('createUploadQueue', () => {
  it('uploads one chunk at a time, in order', async () => {
    const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
    queue.add(chunk(1))
    queue.add(chunk(2))
    await settled()
    expect(sent()).toEqual(['1'])

    settle[0].resolve()
    await settled()
    expect(sent()).toEqual(['1', '2'])
  })

  it('retries the same chunk, waiting longer each time', async () => {
    const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
    queue.add(chunk(1))
    queue.add(chunk(2))
    await settled()
    settle[0].reject(unavailable())
    await vi.advanceTimersByTimeAsync(999)
    expect(sent()).toEqual(['1'])

    await vi.advanceTimersByTimeAsync(1)
    settle[1].reject(unavailable())
    await vi.advanceTimersByTimeAsync(1999)
    expect(sent()).toEqual(['1', '1'])

    await vi.advanceTimersByTimeAsync(1)
    settle[2].resolve()
    await settled()
    expect(sent()).toEqual(['1', '1', '1', '2'])

    // Back to a second, now that one got through.
    settle[3].reject(unavailable())
    await vi.advanceTimersByTimeAsync(1000)
    expect(sent()).toEqual(['1', '1', '1', '2', '2'])
    expect(onGiveUp).not.toHaveBeenCalled()
  })

  it('does not send while it waits to retry', async () => {
    const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
    queue.add(chunk(1))
    await settled()
    settle[0].reject(unavailable())
    await settled()
    queue.add(chunk(2))
    await settled()

    expect(sent()).toEqual(['1'])
  })

  it('gives up after about five minutes of failures', async () => {
    const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
    upload.mockImplementation(() => Promise.reject(unavailable()))
    queue.add(chunk(1))
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    expect(onGiveUp).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(60 * 1000)
    expect(onGiveUp).toHaveBeenCalledExactlyOnceWith(expect.any(RpcError), true)
  })

  it('is as patient with a visitor who keeps switching tabs', async () => {
    const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
    upload.mockImplementation(() => Promise.reject(unavailable()))
    for (let second = 0; second < 5 * 60; second += 10) {
      queue.add(chunk(second))
      queue.flush()
      await vi.advanceTimersByTimeAsync(10_000)
    }
    expect(onGiveUp).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(onGiveUp).toHaveBeenCalledExactlyOnceWith(expect.any(RpcError), true)
  })

  it.each(['Unknown', 'DeadlineExceeded', 'Aborted', 'Internal', 'Unavailable'] as const)(
    'sends a chunk again after %s',
    async code => {
      const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
      queue.add(chunk(1))
      await settled()
      settle[0].reject(new RpcError('no', GrpcCode[code]))
      await vi.advanceTimersByTimeAsync(1000)

      expect(sent()).toEqual(['1', '1'])
      expect(onGiveUp).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['FailedPrecondition', GrpcCode.FailedPrecondition, true],
    ['ResourceExhausted', GrpcCode.ResourceExhausted, true],
    ['PermissionDenied', GrpcCode.PermissionDenied, true],
    ['InvalidArgument', GrpcCode.InvalidArgument, false],
    ['Unauthenticated', GrpcCode.Unauthenticated, false],
  ])('gives up at once on %s', async (_name, code, isOrdinary) => {
    upload.mockImplementation(() => Promise.reject(new RpcError('no', code)))
    const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
    queue.add(chunk(1))
    queue.add(chunk(2))
    await vi.advanceTimersByTimeAsync(120_000)

    expect(sent()).toEqual(['1'])
    expect(onGiveUp).toHaveBeenCalledExactlyOnceWith(expect.any(RpcError), isOrdinary)
  })

  it("gives up on a backlog that would eat the page's memory", async () => {
    const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
    for (let i = 0; i < 4; i++) {
      queue.add(chunk(i, 1024 * 1024))
    }
    expect(onGiveUp).not.toHaveBeenCalled()

    queue.add(chunk(4))
    expect(onGiveUp).toHaveBeenCalledExactlyOnceWith(expect.any(Error), true)
  })

  describe('flush', () => {
    it('sends a chunk just added once, as a keepalive', async () => {
      const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
      queue.add(chunk(1))
      queue.flush()
      queue.flush()
      await settled()

      expect(sent()).toEqual(['1 keepalive'])
    })

    it('sends one already on its way again, since closing the page cancels it', async () => {
      const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
      queue.add(chunk(1))
      await settled()
      queue.flush()
      expect(sent()).toEqual(['1', '1 keepalive'])

      // On a page that stays open after all, whichever copy fails is not worth a retry.
      settle[1].resolve()
      await settled()
      settle[0].reject(unavailable())
      await vi.advanceTimersByTimeAsync(120_000)
      expect(sent()).toEqual(['1', '1 keepalive'])
    })

    it('stops at the first chunk that does not fit, and leaves the rest to ordinary uploads', async () => {
      const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
      queue.add(chunk(1, 20_000))
      queue.add(chunk(2, 20_000))
      queue.add(chunk(3))
      queue.flush()
      await settled()
      expect(sent()).toEqual(['1 keepalive'])

      settle[0].resolve()
      await settled()
      expect(sent()).toEqual(['1 keepalive', '2'])
    })

    it('passes over an optional chunk, which gets there by itself if the page stays', async () => {
      const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
      queue.add(chunk(1, 40_000), true)
      await settled()
      queue.add(chunk(2, 20_000), true)
      queue.add(chunk(3, 30_000))
      queue.flush()
      expect(sent()).toEqual(['1', '3 keepalive'])

      settle[0].resolve()
      settle[1].resolve()
      await settled()
      expect(sent()).toEqual(['1', '3 keepalive', '2'])
    })

    it('sends all that fits, and only what failed again', async () => {
      const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
      queue.add(chunk(1))
      queue.add(chunk(2))
      queue.flush()
      expect(sent()).toEqual(['1 keepalive', '2 keepalive'])

      settle[0].reject(unavailable())
      await settled()
      settle[1].resolve()
      await vi.advanceTimersByTimeAsync(1000)
      expect(sent()).toEqual(['1 keepalive', '2 keepalive', '1'])
    })

    it('does not wait for the time to retry', async () => {
      const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
      queue.add(chunk(1))
      await settled()
      settle[0].reject(unavailable())
      await settled()
      queue.flush()

      expect(sent()).toEqual(['1', '1 keepalive'])
    })

    it('leaves the events their share when a page is hidden and then closed', async () => {
      const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
      queue.add(chunk(1, 20_000))
      queue.add(chunk(2, 20_000))
      queue.flush()
      queue.flush()

      expect(sent()).toEqual(['1 keepalive'])
    })

    it('still counts a keepalive under way whose chunk an ordinary upload has delivered', async () => {
      const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
      queue.add(chunk(1, 20_000))
      await settled()
      queue.flush()
      settle[0].resolve()
      await settled()
      queue.add(chunk(2, 20_000))
      queue.flush()
      expect(sent()).toEqual(['1', '1 keepalive'])

      settle[1].resolve()
      await settled()
      queue.flush()
      expect(sent()).toEqual(['1', '1 keepalive', '2', '2 keepalive'])
    })

    it('leaves the events their share when another recorder is still sending', async () => {
      const stopped = createUploadQueue(upload, onGiveUp, onRetry, leaving)
      stopped.add(chunk(1, 20_000))
      stopped.flush()
      const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
      queue.add(chunk(2, 10_000))
      queue.flush()
      settle[1].resolve()
      await settled()
      queue.add(chunk(3, 20_000))
      queue.flush()
      expect(sent()).toEqual(['1 keepalive', '2 keepalive'])

      settle[0].resolve()
      await settled()
      queue.flush()
      expect(sent()).toEqual(['1 keepalive', '2 keepalive', '3', '3 keepalive'])
    })

    it('retries a keepalive that failed', async () => {
      const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
      queue.add(chunk(1))
      queue.flush()
      settle[0].reject(unavailable())
      await vi.advanceTimersByTimeAsync(1000)

      expect(sent()).toEqual(['1 keepalive', '1'])
    })
  })

  it('is empty once all is uploaded, or cleared, and not while a chunk waits to be sent again', async () => {
    const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
    expect(queue.isEmpty()).toBe(true)
    queue.add(chunk(1))
    await settled()
    settle[0].reject(unavailable())
    await settled()
    expect(queue.isEmpty()).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    settle[1].resolve()
    await settled()
    expect(queue.isEmpty()).toBe(true)

    queue.add(chunk(2))
    queue.clear()
    expect(queue.isEmpty()).toBe(true)
  })

  it('sends nothing more once cleared, a retry included', async () => {
    const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
    queue.add(chunk(1))
    queue.add(chunk(2))
    await settled()
    settle[0].reject(unavailable())
    await settled()
    queue.clear()
    await vi.advanceTimersByTimeAsync(120_000)

    expect(sent()).toEqual(['1'])
  })

  it('does not count a failure that arrives after it was cleared', async () => {
    const queue = createUploadQueue(upload, onGiveUp, onRetry, leaving)
    queue.add(chunk(1))
    await settled()
    queue.clear()
    settle[0].reject(new RpcError('no', GrpcCode.InvalidArgument))
    await settled()

    expect(onGiveUp).not.toHaveBeenCalled()
  })
})
