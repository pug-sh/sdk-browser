import type { GenFile, GenMessage, GenService } from "@bufbuild/protobuf/codegenv2";
import type { RecordingPlatform, RecordingTrigger, RecordingTriggers } from "../../../common/v1/recording_pb.js";
import type { Timestamp } from "@bufbuild/protobuf/wkt";
import type { Message } from "@bufbuild/protobuf";
/**
 * Describes the file sdk/recordings/v1/recordings.proto.
 */
export declare const file_sdk_recordings_v1_recordings: GenFile;
/**
 * @generated from message sdk.recordings.v1.GetRecordingSettingsRequest
 */
export type GetRecordingSettingsRequest = Message<"sdk.recordings.v1.GetRecordingSettingsRequest"> & {};
/**
 * Describes the message sdk.recordings.v1.GetRecordingSettingsRequest.
 * Use `create(GetRecordingSettingsRequestSchema)` to create a new message.
 */
export declare const GetRecordingSettingsRequestSchema: GenMessage<GetRecordingSettingsRequest>;
/**
 * @generated from message sdk.recordings.v1.GetRecordingSettingsResponse
 */
export type GetRecordingSettingsResponse = Message<"sdk.recordings.v1.GetRecordingSettingsResponse"> & {
    /**
     * False when recording is off, for any reason. Every other field is then empty.
     *
     * @generated from field: bool enabled = 1;
     */
    enabled: boolean;
    /**
     * Share of sessions to record, from 0 to 1.
     *
     * @generated from field: double share = 2;
     */
    share: number;
    /**
     * Sessions shorter than this, across all their pages, are kept until retention
     * but never listed, readable or metered.
     *
     * @generated from field: int32 min_duration_ms = 3;
     */
    minDurationMs: number;
    /**
     * @generated from field: common.v1.RecordingTriggers triggers = 4;
     */
    triggers?: RecordingTriggers | undefined;
    /**
     * @generated from field: bool mask_all_text = 5;
     */
    maskAllText: boolean;
};
/**
 * Describes the message sdk.recordings.v1.GetRecordingSettingsResponse.
 * Use `create(GetRecordingSettingsResponseSchema)` to create a new message.
 */
export declare const GetRecordingSettingsResponseSchema: GenMessage<GetRecordingSettingsResponse>;
/**
 * UploadRecordingChunkRequest is one chunk of one stream: about 10 seconds of one page load's
 * recording, compressed. Times are the device's.
 *
 * @generated from message sdk.recordings.v1.UploadRecordingChunkRequest
 */
export type UploadRecordingChunkRequest = Message<"sdk.recordings.v1.UploadRecordingChunkRequest"> & {
    /**
     * @generated from field: string session_id = 1;
     */
    sessionId: string;
    /**
     * One page load in one tab.
     *
     * @generated from field: string stream_id = 2;
     */
    streamId: string;
    /**
     * The chunk's number within its stream, from 0.
     *
     * @generated from field: int32 sequence_number = 3;
     */
    sequenceNumber: number;
    /**
     * @generated from field: string distinct_id = 4;
     */
    distinctId: string;
    /**
     * When the session started, as every tab of it reports. Its UTC day files the
     * session in storage, so a session that crosses midnight stays whole.
     *
     * @generated from field: google.protobuf.Timestamp session_start_time = 5;
     */
    sessionStartTime?: Timestamp | undefined;
    /**
     * @generated from field: google.protobuf.Timestamp stream_start_time = 6;
     */
    streamStartTime?: Timestamp | undefined;
    /**
     * @generated from field: google.protobuf.Timestamp first_event_time = 7;
     */
    firstEventTime?: Timestamp | undefined;
    /**
     * @generated from field: google.protobuf.Timestamp last_event_time = 8;
     */
    lastEventTime?: Timestamp | undefined;
    /**
     * The page's URL, already scrubbed. Sent with a stream's first chunk only.
     *
     * @generated from field: string page_url = 9;
     */
    pageUrl: string;
    /**
     * @generated from field: common.v1.RecordingPlatform platform = 10;
     */
    platform: RecordingPlatform;
    /**
     * @generated from field: string sdk_version = 11;
     */
    sdkVersion: string;
    /**
     * What started this session's recording.
     *
     * @generated from field: common.v1.RecordingTrigger trigger = 12;
     */
    trigger: RecordingTrigger;
    /**
     * @generated from field: int32 rage_click_count = 13;
     */
    rageClickCount: number;
    /**
     * @generated from field: int32 dead_click_count = 14;
     */
    deadClickCount: number;
    /**
     * The chunk, gzip-compressed, at most 900 KiB: with its record it must fit in a NATS message, 1 MiB by default.
     *
     * @generated from field: bytes data = 15;
     */
    data: Uint8Array;
};
/**
 * Describes the message sdk.recordings.v1.UploadRecordingChunkRequest.
 * Use `create(UploadRecordingChunkRequestSchema)` to create a new message.
 */
export declare const UploadRecordingChunkRequestSchema: GenMessage<UploadRecordingChunkRequest>;
/**
 * @generated from message sdk.recordings.v1.UploadRecordingChunkResponse
 */
export type UploadRecordingChunkResponse = Message<"sdk.recordings.v1.UploadRecordingChunkResponse"> & {};
/**
 * Describes the message sdk.recordings.v1.UploadRecordingChunkResponse.
 * Use `create(UploadRecordingChunkResponseSchema)` to create a new message.
 */
export declare const UploadRecordingChunkResponseSchema: GenMessage<UploadRecordingChunkResponse>;
/**
 * Session replay for the SDKs. A server without file storage doesn't serve it. A
 * project records only once an admin turns recording on (and, on Pug Cloud, an
 * operator enables the org).
 *
 * @generated from service sdk.recordings.v1.RecordingsService
 */
export declare const RecordingsService: GenService<{
    /**
     * GetRecordingSettings is the one read on the SDK boundary, an approved exception to its
     * write-only rule. It returns what an SDK needs to decide whether to record, and
     * never why recording is off. It is a Connect GET, so a browser can send JSON.
     *
     * @generated from rpc sdk.recordings.v1.RecordingsService.GetRecordingSettings
     */
    getRecordingSettings: {
        methodKind: "unary";
        input: typeof GetRecordingSettingsRequestSchema;
        output: typeof GetRecordingSettingsResponseSchema;
    };
    /**
     * UploadRecordingChunk takes one chunk of a session's recording.
     *
     * @generated from rpc sdk.recordings.v1.RecordingsService.UploadRecordingChunk
     */
    uploadRecordingChunk: {
        methodKind: "unary";
        input: typeof UploadRecordingChunkRequestSchema;
        output: typeof UploadRecordingChunkResponseSchema;
    };
}>;
