import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import type { Message } from "@bufbuild/protobuf";
/**
 * Describes the file common/events/v1/ad_events.proto.
 */
export declare const file_common_events_v1_ad_events: GenFile;
/**
 * What one campaign cost on one day, on any ad network. The Retention insight
 * divides what the campaign's people brought in by it (return on ad spend). It is a
 * report and nothing a person did, so its kind has no past tense.
 *
 *   - Its time is on the day the money was spent, also when it is sent later.
 *   - `source`, `medium`, `campaign`, `term` and `content` are what the ads' links
 *     have in `utm_source` and so on, letter for letter: they match `$utmSource` and
 *     so on of the page people land on. `source` tells the networks apart.
 *   - Several events of a day add up. Send a later correction as the difference,
 *     which can be below 0.
 *
 * @generated from message common.events.v1.AdSpendProperties
 */
export type AdSpendProperties = Message<"common.events.v1.AdSpendProperties"> & {
    /**
     * @generated from field: double amount = 1;
     */
    amount: number;
    /**
     * @generated from field: string currency = 2;
     */
    currency: string;
    /**
     * @generated from field: string source = 3;
     */
    source: string;
    /**
     * @generated from field: string medium = 4;
     */
    medium: string;
    /**
     * @generated from field: string campaign = 5;
     */
    campaign: string;
    /**
     * @generated from field: string term = 6;
     */
    term: string;
    /**
     * @generated from field: string content = 7;
     */
    content: string;
    /**
     * @generated from field: int32 impressions = 8;
     */
    impressions: number;
    /**
     * @generated from field: int32 clicks = 9;
     */
    clicks: number;
};
/**
 * Describes the message common.events.v1.AdSpendProperties.
 * Use `create(AdSpendPropertiesSchema)` to create a new message.
 */
export declare const AdSpendPropertiesSchema: GenMessage<AdSpendProperties>;
/**
 * One ad shown to somebody, and what it earned. `amount` has the same name as in
 * `purchase`, so that one chart can add up both. The kind has no past tense, since
 * ad SDKs call it this.
 *
 *   - Send one for each ad, from where the ad SDK reports what it earned.
 *   - `amount` is in dollars, euros and so on, and mostly less than 0.01. AdMob on
 *     Android reports millionths (`valueMicros`), so divide those by 1,000,000.
 *   - `source` is the ad network the ad came from. `format` is `banner`,
 *     `interstitial`, `rewarded` and the like, `unit` the ad unit, and `placement`
 *     where it was shown, such as `level_end`.
 *
 * @generated from message common.events.v1.AdImpressionProperties
 */
export type AdImpressionProperties = Message<"common.events.v1.AdImpressionProperties"> & {
    /**
     * @generated from field: double amount = 1;
     */
    amount: number;
    /**
     * @generated from field: string currency = 2;
     */
    currency: string;
    /**
     * @generated from field: string source = 3;
     */
    source: string;
    /**
     * @generated from field: string format = 4;
     */
    format: string;
    /**
     * @generated from field: string unit = 5;
     */
    unit: string;
    /**
     * @generated from field: string placement = 6;
     */
    placement: string;
};
/**
 * Describes the message common.events.v1.AdImpressionProperties.
 * Use `create(AdImpressionPropertiesSchema)` to create a new message.
 */
export declare const AdImpressionPropertiesSchema: GenMessage<AdImpressionProperties>;
