export function watchNavigation(onChange, attributeFilter) {
  const navigation = window.navigation;
  let pathname = location.pathname;

  function sync() {
    pathname = location.pathname;
    onChange?.();
  }

  window.addEventListener('pageshow', sync);

  if (navigation?.currentEntry) {
    navigation.addEventListener('currententrychange', sync);
    return {
      sync,
      stop() {
        navigation.removeEventListener('currententrychange', sync);
        window.removeEventListener('pageshow', sync);
        onChange = null;
      }
    };
  }

  // Older browsers have no event for pushState or replaceState.
  function checkPath() {
    if (pathname !== location.pathname) sync();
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

  return {
    sync,
    stop() {
      observer.disconnect();
      restoreMethods.forEach((restore) => restore());
      window.removeEventListener('popstate', checkPath);
      window.removeEventListener('pageshow', sync);
      // A later History wrapper may still hold our wrapper after teardown.
      onChange = null;
    }
  };
}
