import type { GenEnum, GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import type { Message } from "@bufbuild/protobuf";
/**
 * Describes the file common/v1/recording.proto.
 */
export declare const file_common_v1_recording: GenFile;
/**
 * What records a session the share didn't pick.
 *
 * @generated from message common.v1.RecordingTriggers
 */
export type RecordingTriggers = Message<"common.v1.RecordingTriggers"> & {
    /**
     * Record a session once a rage click happens in it.
     *
     * @generated from field: bool rage_clicked = 1;
     */
    rageClicked: boolean;
    /**
     * Record a session once a dead click happens in it.
     *
     * @generated from field: bool dead_clicked = 2;
     */
    deadClicked: boolean;
    /**
     * Event kinds, with the same character set and length limit as an event's kind.
     *
     * @generated from field: repeated string event_names = 3;
     */
    eventNames: string[];
};
/**
 * Describes the message common.v1.RecordingTriggers.
 * Use `create(RecordingTriggersSchema)` to create a new message.
 */
export declare const RecordingTriggersSchema: GenMessage<RecordingTriggers>;
/**
 * Where a session recording was made. Session replay's SDK upload, its chunks
 * waiting in NATS and the dashboard's reads all use it.
 *
 * @generated from enum common.v1.RecordingPlatform
 */
export declare enum RecordingPlatform {
    /**
     * @generated from enum value: RECORDING_PLATFORM_UNSPECIFIED = 0;
     */
    UNSPECIFIED = 0,
    /**
     * A website, recorded as page changes by the browser SDK.
     *
     * @generated from enum value: RECORDING_PLATFORM_WEB = 1;
     */
    WEB = 1,
    /**
     * An app, recorded as masked screenshots by a mobile SDK.
     *
     * @generated from enum value: RECORDING_PLATFORM_APP = 2;
     */
    APP = 2
}
/**
 * Describes the enum common.v1.RecordingPlatform.
 */
export declare const RecordingPlatformSchema: GenEnum<RecordingPlatform>;
/**
 * Why a session was recorded.
 *
 * @generated from enum common.v1.RecordingTrigger
 */
export declare enum RecordingTrigger {
    /**
     * @generated from enum value: RECORDING_TRIGGER_UNSPECIFIED = 0;
     */
    UNSPECIFIED = 0,
    /**
     * The project's share of sessions picked it.
     *
     * @generated from enum value: RECORDING_TRIGGER_SHARE = 1;
     */
    SHARE = 1,
    /**
     * @generated from enum value: RECORDING_TRIGGER_RAGE_CLICK = 2;
     */
    RAGE_CLICK = 2,
    /**
     * @generated from enum value: RECORDING_TRIGGER_DEAD_CLICK = 3;
     */
    DEAD_CLICK = 3,
    /**
     * An event the project's admin named.
     *
     * @generated from enum value: RECORDING_TRIGGER_EVENT = 4;
     */
    EVENT = 4
}
/**
 * Describes the enum common.v1.RecordingTrigger.
 */
export declare const RecordingTriggerSchema: GenEnum<RecordingTrigger>;
