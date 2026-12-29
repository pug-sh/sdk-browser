import { safely } from '../safely.js'
import type { TrackFn, WellKnownEventName } from '../track.js'
import { isElement, scrubResolvedUrl } from '../utils.js'

const eventFormStart = 'form_start' satisfies WellKnownEventName
const eventFormSubmit = 'form_submit' satisfies WellKnownEventName

export const setupFormTracking = (track: TrackFn) => {
  const formsSeen = new WeakSet<HTMLFormElement>()

  // Like `action` below, none of these reads is necessarily a string despite the DOM types:
  // HTMLFormElement is [LegacyOverrideBuiltIns], so a control named "id" or "name" — routine markup
  // on signup, contact and CRUD forms — shadows the IDL attribute with the element itself. Shipped
  // unguarded, the element serialized as "{}" (or was dropped with a warning on every
  // form_start/submit when a framework's own enumerable props made JSON.stringify throw), and its
  // truthiness defeated the '(anonymous)' fallback. A non-string reads as absent.
  const formIdentity = (form: HTMLFormElement): { formId: string; formName: string } => {
    const id = form.id
    const name = form.name
    return {
      formId: typeof id === 'string' && id !== '' ? id : '(anonymous)',
      formName: typeof name === 'string' ? name : '',
    }
  }

  // form_start fires on first input, not focus — avoids false positives from tab navigation
  const onInput = safely('Tracking the start of a form', (event: Event) => {
    if (!event.target) {
      return
    }
    const form = (event.target as HTMLInputElement).form

    // A web component's `form` can be the text of its attribute, which a WeakSet refuses with an error.
    if (isElement(form) && !formsSeen.has(form)) {
      formsSeen.add(form)
      track(eventFormStart, formIdentity(form))
    }
  })

  const onSubmit = safely('Tracking a submitted form', (event: Event) => {
    if (!event.target) {
      return
    }
    const form = event.target as HTMLFormElement
    // '' rather than the shadowing element — serialized, it reads as data.
    const action = form.action
    track(eventFormSubmit, {
      action: typeof action === 'string' ? scrubResolvedUrl(action) : '',
      ...formIdentity(form),
    })
  })

  window.addEventListener('input', onInput, true)
  window.addEventListener('submit', onSubmit, true)

  return () => {
    window.removeEventListener('input', onInput, true)
    window.removeEventListener('submit', onSubmit, true)
  }
}
