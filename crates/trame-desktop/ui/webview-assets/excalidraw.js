import { exportToSvg, restore } from "@excalidraw/excalidraw";

globalThis.trameRenderDiagram = async (root, source, dark = false) => {
  const data = JSON.parse(source);
  if (!Array.isArray(data?.elements)) {
    throw new Error("Excalidraw scenes must contain an elements array.");
  }

  const scene = restore(data, null, null);
  const svg = await exportToSvg({
    elements: scene.elements,
    appState: {
      ...scene.appState,
      exportBackground: true,
      exportEmbedScene: false,
      exportWithDarkMode: dark,
    },
    files: scene.files,
    exportPadding: 24,
    renderEmbeddables: false,
    skipInliningFonts: true,
  });
  svg.style.height = "auto";
  root.replaceChildren(svg);
};
