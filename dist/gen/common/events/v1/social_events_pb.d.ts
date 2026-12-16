import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import type { Message } from "@bufbuild/protobuf";
/**
 * Describes the file common/events/v1/social_events.proto.
 */
export declare const file_common_events_v1_social_events: GenFile;
/**
 * Common `content_type` values: "article", "product", "image", "video",
 * "link". Common `method` values: "copy_link", "email", "sms", "whatsapp",
 * "facebook", "x", "linkedin". `item_id` is the shared item's own
 * identifier, such as a product or post id.
 *
 * @generated from message common.events.v1.ShareProperties
 */
export type ShareProperties = Message<"common.events.v1.ShareProperties"> & {
    /**
     * @generated from field: string content_type = 1;
     */
    contentType: string;
    /**
     * @generated from field: string method = 2;
     */
    method: string;
    /**
     * @generated from field: string item_id = 3;
     */
    itemId: string;
};
/**
 * Describes the message common.events.v1.ShareProperties.
 * Use `create(SharePropertiesSchema)` to create a new message.
 */
export declare const SharePropertiesSchema: GenMessage<ShareProperties>;
