import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire'
import type { RecordingPlatform } from '../gen/common/v1/recording_pb.js'
import type { UploadRecordingChunkRequest } from '../gen/sdk/recordings/v1/recordings_pb.js'
import { SDK_VERSION } from '../version.js'

const WEB: RecordingPlatform.WEB = 1

type TimeField = 'sessionStartTime' | 'streamStartTime' | 'firstEventTime' | 'lastEventTime'
type ConstantField = '$typeName' | '$unknown' | 'platform' | 'sdkVersion'

/** An `UploadRecordingChunkRequest`, with its times in epoch milliseconds. */
export type ChunkMessage = Required<Omit<UploadRecordingChunkRequest, TimeField | ConstantField>> &
  Record<TimeField, number>

/**
 * Written field by field rather than with `toBinary`, which needs the message's descriptor and the
 * protobuf runtime: 21 KB gzipped that the CDN's second file would carry again.
 * encode.test.ts decodes it with the generated schema.
 */
export const encodeChunk = (chunk: ChunkMessage): Uint8Array<ArrayBuffer> => {
  const writer = new BinaryWriter()
  const string = (field: number, value: string) => writer.tag(field, WireType.LengthDelimited).string(value)
  const int32 = (field: number, value: number) => writer.tag(field, WireType.Varint).int32(value)
  const time = (field: number, ms: number) => {
    const seconds = Math.floor(ms / 1000)
    writer.tag(field, WireType.LengthDelimited).fork()
    writer.tag(1, WireType.Varint).int64(seconds)
    int32(2, Math.floor(ms - seconds * 1000) * 1e6)
    writer.join()
  }

  string(1, chunk.sessionId)
  string(2, chunk.streamId)
  int32(3, chunk.sequenceNumber)
  string(4, chunk.distinctId)
  time(5, chunk.sessionStartTime)
  time(6, chunk.streamStartTime)
  time(7, chunk.firstEventTime)
  time(8, chunk.lastEventTime)
  if (chunk.pageUrl) {
    string(9, chunk.pageUrl)
  }
  int32(10, WEB)
  string(11, SDK_VERSION)
  int32(12, chunk.trigger)
  int32(13, chunk.rageClickCount)
  int32(14, chunk.deadClickCount)
  writer.tag(15, WireType.LengthDelimited).bytes(chunk.data)
  return writer.finish()
}
