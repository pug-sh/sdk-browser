// Not document.currentScript: Document is [LegacyOverrideBuiltIns], so <img name="currentScript">
// shadows it. A lookup that starts at the prototype skips those named properties.
export const readCurrentScript = () => {
    try {
        return Reflect.get(Object.getPrototypeOf(document), 'currentScript', document);
    }
    catch {
        // A micro-frontend sandbox's Proxy document fails the getter's brand check.
        return null;
    }
};
