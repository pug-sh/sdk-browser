import { expect, it, vi } from 'vitest'
import { RecordingTrigger } from '../gen/common/v1/recording_pb.js'
import { startRecording } from './recorder.js'

// In a file of its own: what rrweb had installed by then stays on the page.
it('stops when rrweb fails while it installs its observers', async () => {
  const { defineProperty } = Object
  vi.spyOn(Object, 'defineProperty').mockImplementation((target, key, descriptor) => {
    if (target === HTMLInputElement.prototype) {
      throw new TypeError('Cannot redefine property: value')
    }
    return defineProperty(target, key, descriptor)
  })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const upload = vi.fn(async () => {})
  const log = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() }
  startRecording({
    session: () => ({
      sessionId: 'a',
      startTime: 1,
      distinctId: 'b',
      trigger: RecordingTrigger.SHARE,
      maskAllText: false,
    }),
    upload,
    scrubUrl: url => url,
    maskPageUrl: url => url,
    getSafeLinkTarget: () => undefined,
    log,
  })
  await new Promise(resolve => setTimeout(resolve, 10))

  expect(upload).not.toHaveBeenCalled()
  expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('stopped'), expect.any(Error))
})
