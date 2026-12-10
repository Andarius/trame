import { createContext, memo, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { FRONTEND_PLUGINS, registry, type CardFace } from "./index";
import { PluginSlot } from "./PluginSlot";

type Faces = Record<string, CardFace>;
const FacesContext = createContext<Faces>({});
export const useCardFaces = () => useContext(FacesContext);

// Each plugin owns its hook order and error boundary.
const FaceSource = memo(function FaceSource({ id, useFaces, publish }: {
  id: string; useFaces: () => Faces; publish: (id: string, faces: Faces) => void;
}) {
  const faces = useFaces();
  useEffect(() => { publish(id, faces); }, [id, faces, publish]);
  useEffect(() => () => publish(id, {}), [id, publish]);
  return null;
});

export function CardFacesProvider({ children }: { children: ReactNode }) {
  const [byPlugin, setByPlugin] = useState<Record<string, Faces>>({});
  const publish = useCallback((id: string, faces: Faces) => {
    setByPlugin((old) => old[id] === faces ? old : { ...old, [id]: faces });
  }, []);
  const merged = useMemo(() => Object.assign({}, ...FRONTEND_PLUGINS.map((p) => byPlugin[p.id])), [byPlugin]);
  return <>
    {FRONTEND_PLUGINS.map((p) => p.useCardFaces && !registry.failures.has(p.id) &&
      <PluginSlot key={p.id} id={p.id}><FaceSource id={p.id} useFaces={p.useCardFaces} publish={publish} /></PluginSlot>)}
    <FacesContext.Provider value={merged}>{children}</FacesContext.Provider>
  </>;
}
