import { fromBinary, toBinary } from '@bufbuild/protobuf'
import { timestampMs } from '@bufbuild/protobuf/wkt'
import { describe, expect, it } from 'vitest'
import { RecordingPlatform, RecordingTrigger } from '../gen/common/v1/recording_pb.js'
import { UploadRecordingChunkRequestSchema } from '../gen/sdk/recordings/v1/recordings_pb.js'
import { SDK_VERSION } from '../version.js'
import { encodeChunk } from './encode.js'

const CHUNK = {
  sessionId: '01234567-0123-7123-8123-0123456789ab',
  streamId: '01234567-0123-7123-8123-0123456789cd',
  sequenceNumber: 300,
  distinctId: 'usér-1',
  sessionStartTime: 1_766_600_000_001,
  streamStartTime: 1_766_600_001_250,
  firstEventTime: 1_766_600_002_500,
  lastEventTime: 1_766_600_012_999,
  pageUrl: 'https://example.com/a?b=c',
  trigger: RecordingTrigger.DEAD_CLICK,
  rageClickCount: 2,
  deadClickCount: 130,
  data: new Uint8Array([31, 139, 0, 255]),
}

describe('encodeChunk', () => {
  // Every field of the schema: one the backend adds fails here, since the encoder does not come from it.
  it('writes each field as the schema has it', () => {
    const message = fromBinary(UploadRecordingChunkRequestSchema, encodeChunk(CHUNK))

    expect(message.$unknown).toBeUndefined()
    const { sessionStartTime, streamStartTime, firstEventTime, lastEventTime, ...rest } = CHUNK
    const times = { sessionStartTime, streamStartTime, firstEventTime, lastEventTime }
    const decoded = Object.fromEntries(
      UploadRecordingChunkRequestSchema.fields.map(({ localName }) => {
        const value = message[localName as keyof typeof message]
        return [localName, localName in times ? timestampMs(value as typeof message.sessionStartTime & object) : value]
      }),
    )
    expect(decoded).toStrictEqual({ ...rest, ...times, platform: RecordingPlatform.WEB, sdkVersion: SDK_VERSION })
    // fromBinary goes by a field's number alone and lets a wrong wire type pass. The server does not.
    expect(encodeChunk(CHUNK)).toEqual(toBinary(UploadRecordingChunkRequestSchema, message))
  })

  it('leaves the page address out of all but the first chunk', () => {
    const message = fromBinary(UploadRecordingChunkRequestSchema, encodeChunk({ ...CHUNK, pageUrl: '' }))

    expect(Object.hasOwn(message, 'pageUrl')).toBe(false)
  })

  it('takes fractions of a millisecond', () => {
    const message = fromBinary(UploadRecordingChunkRequestSchema, encodeChunk({ ...CHUNK, firstEventTime: 1500.75 }))

    expect(message.firstEventTime).toMatchObject({ seconds: 1n, nanos: 500_000_000 })
  })
})
