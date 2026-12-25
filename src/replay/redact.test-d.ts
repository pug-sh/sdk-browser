/**
 * Type-level tests for what redact.ts leaves alone. Never executed and never emitted.
 *
 * The redactor passes on every incremental event but mutations and inputs, which is sound only while somebody has
 * looked at each kind there is. An rrweb upgrade that adds one, or a member to a mutation, fails here.
 */
import type { IncrementalSource, mutationCallbackParam } from '@rrweb/types'

type Redacted = IncrementalSource.Mutation | IncrementalSource.Input
type WithoutText =
  | IncrementalSource.MouseMove
  | IncrementalSource.MouseInteraction
  | IncrementalSource.Scroll
  | IncrementalSource.ViewportResize
  | IncrementalSource.TouchMove
  | IncrementalSource.MediaInteraction
  | IncrementalSource.Drag
  | IncrementalSource.Selection
  | IncrementalSource.CustomElement
// Their URLs are scrubbed in the finished JSON.
type Css = IncrementalSource.StyleSheetRule | IncrementalSource.StyleDeclaration | IncrementalSource.AdoptedStyleSheet
// recorder.ts does not switch these on.
type NotRecorded = IncrementalSource.CanvasMutation | IncrementalSource.Font | IncrementalSource.Log

declare const unknownSource: Exclude<IncrementalSource, Redacted | WithoutText | Css | NotRecorded>
const noSource: never = unknownSource

declare const unknownMember: Exclude<
  keyof mutationCallbackParam,
  'adds' | 'attributes' | 'texts' | 'removes' | 'isAttachIframe'
>
const noMember: never = unknownMember

void noSource
void noMember
