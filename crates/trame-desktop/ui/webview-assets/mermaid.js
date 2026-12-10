import mermaid from "mermaid";

let nextDiagramId = 0;

globalThis.trameRenderDiagram = async (root, source, dark = false) => {
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: dark ? "dark" : "default",
    fontFamily: "system-ui, sans-serif",
    ...(dark && { themeVariables: { primaryColor: "#c98a63" } }),
  });
  const { svg } = await mermaid.render(`trame-diagram-${nextDiagramId++}`, source, root);
  root.innerHTML = svg;
};
