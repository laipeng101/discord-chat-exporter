export function watchNavigation(onChange, attributeFilter) {
  const navigation = window.navigation;
  window.addEventListener('pageshow', onChange);

  if (navigation?.currentEntry) {
    navigation.addEventListener('currententrychange', onChange);
    return () => {
      navigation.removeEventListener('currententrychange', onChange);
      window.removeEventListener('pageshow', onChange);
    };
  }

  // Older browsers have no event for pushState or replaceState.
  let pathname = location.pathname;
  function checkPath() {
    const nextPath = location.pathname;
    if (pathname === nextPath) return;
    pathname = nextPath;
    onChange?.();
  }
  const { history } = window;
  const restoreMethods = ['pushState', 'replaceState'].map((name) => {
    const original = history[name];
    const descriptor = Object.getOwnPropertyDescriptor(history, name);
    function wrapped(...args) {
      const result = Reflect.apply(original, this, args);
      checkPath();
      return result;
    }
    Reflect.set(history, name, wrapped);
    return () => {
      // A later wrapper may still call this one. Leave it in place and inert.
      if (history[name] !== wrapped) return;
      if (descriptor) Reflect.defineProperty(history, name, descriptor);
      else Reflect.deleteProperty(history, name);
    };
  });

  // An app can retain the original History methods or run in a different world.
  // A DOM update then gives us a chance to reconcile only the address.
  const observer = new MutationObserver(checkPath);
  observer.observe(document, { childList: true, subtree: true, attributeFilter });
  window.addEventListener('popstate', checkPath);

  return () => {
    observer.disconnect();
    restoreMethods.forEach((restore) => restore());
    window.removeEventListener('popstate', checkPath);
    window.removeEventListener('pageshow', onChange);
    // A later History wrapper may still hold our wrapper after teardown.
    onChange = null;
  };
}
