import { loadRuntimePlugins } from "./plugins/runtime";
import { CardFacesProvider } from "./plugins/card-faces";
import { App } from "./app/App";
import { Gallery } from "./gallery";
import { Probe } from "./probe";
import { render } from "./reconciler";
import { testRenderer } from "./self-test";

if (globalThis.__TRAME_SELF_TEST__) testRenderer();
else if (globalThis.__trameScreen === "gallery") render(<Gallery />);
else if (globalThis.__trameScreen === "kit") render(<Gallery initialTab="Kit" />);
else if (globalThis.__trameScreen === "kit-dark") render(<Gallery initialTab="Kit" initialDark />);
else if (globalThis.__trameScreen === "webview") render(<Gallery initialTab="Webview" />);
else if (globalThis.__trameScreen === "probe") render(<Probe trace={globalThis.__trameTrace} />);
else void loadRuntimePlugins().then(() => render(<CardFacesProvider><App /></CardFacesProvider>));
