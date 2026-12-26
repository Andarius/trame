import { hostEvents } from "./services";
import { createElement, useRef, useState } from "react";
import { render } from "./index";
import type { PasteEvent } from "./jsx-runtime";

const expected = [
  ["start", "", "a字🧑‍💻b", true],
  ["update", "字🧑‍💻", "a字🧑‍💻b", true],
  ["update", "日本", "a日本b", true],
  ["end", "日本語", "a日本語b", false],
  ["change", undefined, "a日本語b", false],
  ["change", undefined, "a🧪b", false],
  ["change", undefined, "a日本語b", false],
] as const;

interface InputEvent {
  data?: string;
  value: string;
  target: { value: string };
  isComposing: boolean;
}

function InputProbe() {
  const [value, setValue] = useState("a🧪b");
  const next = useRef(0);
  function record(kind: string, event: InputEvent) {
    const row = expected[next.current++];
    if (
      !row || row[0] !== kind || row[1] !== event.data || row[2] !== event.value
      || row[2] !== event.target.value || row[3] !== event.isComposing
    ) {
      throw new Error(`Unexpected textarea event ${next.current}: ${kind} ${JSON.stringify(event.value)}`);
    }
  }
  return createElement("textarea", {
    value,
    onCompositionStart: (event: InputEvent) => record("start", event),
    onCompositionUpdate: (event: InputEvent) => record("update", event),
    onCompositionEnd: (event: InputEvent) => record("end", event),
    onChange: (event: InputEvent) => {
      record("change", event);
      setValue(event.target.value);
    },
  });
}

// a textarea whose value is how the last paste ended, even one made in a box that is gone
function PasteProbe({ ended }: { ended: string }) {
  return createElement("textarea", {
    value: ended,
    onPaste: ({ files }: PasteEvent) => {
      const names = files.then((all) => all.map((f) => `${f.name} ${f.type} ${f.size}`).join() || "none", (error: Error) => error.message);
      void names.then((ended) => render(createElement(PasteProbe, { ended })));
    },
  });
}

export function installInputSelfTest() {
  const dispatch = hostEvents.dispatchEvent;
  hostEvents.dispatchEvent = (id, name, json) => {
    if (id === 0 && name === "hostTestInput") {
      render(createElement(InputProbe));
    } else if (id === 0 && name === "hostTestPaste") {
      render(createElement(PasteProbe, { ended: "" }));
    } else {
      dispatch(id, name, json);
    }
  };
}
