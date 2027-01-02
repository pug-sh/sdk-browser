import type { UploadRecordingChunkRequest } from '../gen/sdk/recordings/v1/recordings_pb.js';
type TimeField = 'sessionStartTime' | 'streamStartTime' | 'firstEventTime' | 'lastEventTime';
type ConstantField = '$typeName' | '$unknown' | 'platform' | 'sdkVersion';
/** An `UploadRecordingChunkRequest`, with its times in epoch milliseconds. */
export type ChunkMessage = Required<Omit<UploadRecordingChunkRequest, TimeField | ConstantField>> & Record<TimeField, number>;
/**
 * Written field by field rather than with `toBinary`, which needs the message's descriptor and the
 * protobuf runtime: 21 KB gzipped that the CDN's second file would carry again.
 * encode.test.ts decodes it with the generated schema.
 */
export declare const encodeChunk: (chunk: ChunkMessage) => Uint8Array<ArrayBuffer>;
export {};
