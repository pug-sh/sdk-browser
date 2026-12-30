import { expect, it, vi } from 'vitest'
import { RecordingTrigger } from '../gen/common/v1/recording_pb.js'
import { startRecording } from './recorder.js'

// In a file of its own, because what rrweb leaves behind would record along in the tests after it.
it('keeps the errors of rrweb from the page when it fails halfway, and leaves the observers there that it had', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const log = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() }
  Object.defineProperty(document, 'defaultView', { value: document.body, configurable: true })
  startRecording({
    session: () => ({
      sessionId: '00000000-0000-7000-8000-000000000001',
      startTime: Date.now(),
      distinctId: 'anon-1',
      trigger: RecordingTrigger.SHARE,
      maskAllText: false,
    }),
    upload: () => Promise.resolve(),
    scrubUrl: url => url,
    maskPageUrl: url => url,
    getSafeLinkTarget: () => '',
    log,
    leaving: { bytes: 0 },
  })
  expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('stopped'), expect.any(Error))

  document.dispatchEvent(new Event('scroll'))
  expect(log.debug).toHaveBeenLastCalledWith(expect.stringContaining('missed'), expect.any(TypeError))
})
