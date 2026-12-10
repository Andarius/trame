import { hostEvents } from "./services";
import { createRef, useLayoutEffect } from "react";
import { createPortal, render, textInputFocused, type HostRef } from "./index";

export function testHostRefs() {
  const section = createRef<HostRef>();
  const trigger = createRef<HostRef>();
  let cleanups = 0;
  let width = -1;
  function Probe() {
    useLayoutEffect(() => {
      width = trigger.current!.getBoundingClientRect().width;
      return () => {
        cleanups++;
      };
    }, []);
    return (
      <div ref={section}>
        <button ref={trigger}>Open</button>
        {createPortal(<span>Overlay</span>)}
      </div>
    );
  }

  render(<Probe />);
  if (!section.current?.contains(trigger.current) || trigger.current?.contains(section.current)) {
    throw new Error("contains() lost the host parent relationship");
  }
  if (width !== -1) throw new Error("Layout effect ran before native measurement");
  const id = trigger.current!.id;
  hostEvents.dispatchEvent(0, "hostLayout", JSON.stringify([[id, 7, 9, 85, 32, 0, 0]]));
  if (Number(width) !== 85 || trigger.current!.getBoundingClientRect().bottom !== 41) {
    throw new Error("Layout effect received the wrong native bounds");
  }
  render(null);
  if (cleanups !== 1 || trigger.current !== null) throw new Error("Unmount did not release the measured ref");

  render(<Probe />);
  render(null);
  hostEvents.dispatchEvent(0, "hostLayout", "[]");
  if (cleanups !== 1) throw new Error("Unmounted measurement ran a stale layout effect");

  const field = createRef<HostRef>();
  render(<richtext ref={field} value="a🧪b" />);
  const fieldId = field.current?.id;
  if (fieldId === undefined) throw new Error("Rich text ref missed its native node");
  hostEvents.dispatchEvent(fieldId, "onFocus", "{}");
  if (!textInputFocused()) throw new Error("Rich text focus missed the focused input state");
  field.current?.setSelectionRange(1, 3, "backward");
  render(null);
  if (textInputFocused()) throw new Error("Unmounted rich text retained the focused input state");
}
