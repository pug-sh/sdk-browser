import { safely } from '../safely.js';
import { getSafeElementText, getSafeLinkTarget, isClickSuppressed, isElement, native } from '../utils.js';
const eventClick = 'click';
const MAX_TEXT_LENGTH = 50;
export const setupClickTracking = (track) => {
    // A label click and the click the browser forwards to its control are both kept: they are two
    // elements, and only the control's click carries its id.
    const onClick = safely('Tracking a click', (event) => {
        const target = event.target;
        if (!isElement(target)) {
            return;
        }
        const suppressed = isClickSuppressed(event);
        const href = suppressed ? undefined : getSafeLinkTarget(target);
        track(eventClick, {
            class: native(target, 'getAttribute')('class') ?? '',
            id: native(target, 'id'),
            tag: native(target, 'tagName'),
            // Own text only; structural fields still send so the click keeps counting.
            text: suppressed ? '' : getSafeElementText(target, MAX_TEXT_LENGTH),
            x: event.clientX,
            y: event.clientY,
            ...(href ? { href } : {}),
        });
    });
    window.addEventListener('click', onClick, true);
    return () => window.removeEventListener('click', onClick, true);
};
