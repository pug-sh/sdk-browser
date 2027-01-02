import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { SDK_VERSION } from '../version.js';
const WEB = 1;
/**
 * Written field by field rather than with `toBinary`, which needs the message's descriptor and the
 * protobuf runtime: 21 KB gzipped that the CDN's second file would carry again.
 * encode.test.ts decodes it with the generated schema.
 */
export const encodeChunk = (chunk) => {
    const writer = new BinaryWriter();
    const string = (field, value) => writer.tag(field, WireType.LengthDelimited).string(value);
    const int32 = (field, value) => writer.tag(field, WireType.Varint).int32(value);
    const time = (field, ms) => {
        const seconds = Math.floor(ms / 1000);
        writer.tag(field, WireType.LengthDelimited).fork();
        writer.tag(1, WireType.Varint).int64(seconds);
        int32(2, Math.floor(ms - seconds * 1000) * 1e6);
        writer.join();
    };
    string(1, chunk.sessionId);
    string(2, chunk.streamId);
    int32(3, chunk.sequenceNumber);
    string(4, chunk.distinctId);
    time(5, chunk.sessionStartTime);
    time(6, chunk.streamStartTime);
    time(7, chunk.firstEventTime);
    time(8, chunk.lastEventTime);
    if (chunk.pageUrl) {
        string(9, chunk.pageUrl);
    }
    int32(10, WEB);
    string(11, SDK_VERSION);
    int32(12, chunk.trigger);
    int32(13, chunk.rageClickCount);
    int32(14, chunk.deadClickCount);
    writer.tag(15, WireType.LengthDelimited).bytes(chunk.data);
    return writer.finish();
};
