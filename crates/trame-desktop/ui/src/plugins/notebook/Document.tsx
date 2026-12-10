import { useEffect, useRef, useState } from "react";
import { Play } from "lucide-react";
import { Markdown } from "../../md/md";
import { CodeSource } from "../../md/md-highlight";
import { getNotebook, notebookText, type Notebook, type NotebookOutput } from "./api";
import { NotebookKernel } from "./kernel";

const ansi = /\x1b\[[0-?]*[ -/]*[@-~]/g;

function Output({ output }: { output: NotebookOutput }) {
  const mime = output.data?.["image/png"] ? "image/png" : output.data?.["image/jpeg"] ? "image/jpeg" : null;
  const failed = output.output_type === "error";
  if (mime) return <img className="max-w-full self-start" src={`data:${mime};base64,${notebookText(output.data?.[mime])}`} alt="Cell output" />;
  const content = failed
    ? output.traceback?.join("\n") || `${output.ename ?? "Error"}: ${output.evalue ?? ""}`
    : notebookText(output.text ?? output.data?.["text/plain"]) || "Open in JupyterLab to view this output.";
  return <span className={`break-words whitespace-pre-wrap font-mono text-xs leading-5 ${failed || output.name === "stderr" ? "text-blocked" : "text-ink-soft"}`}>
    {content.replace(ansi, "")}
  </span>;
}

export function NotebookDocument({ path, kernels, disabled }: {
  path: string;
  kernels: Set<NotebookKernel>;
  disabled: boolean;
}) {
  const [document, setDocument] = useState<Notebook>();
  const [error, setError] = useState("");
  const [outputs, setOutputs] = useState<Record<number, NotebookOutput[]>>({});
  const [running, setRunning] = useState<number | null>(null);
  const active = useRef(false);
  const launch = useRef(false);
  const kernel = useRef<NotebookKernel | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const runner = new NotebookKernel();
    active.current = true;
    kernel.current = runner;
    kernels.add(runner);
    void getNotebook(path, controller.signal).then((notebook) => {
      if (!controller.signal.aborted) setDocument(notebook);
    }).catch((e: Error) => {
      if (!controller.signal.aborted) setError(e.message);
    });
    return () => {
      controller.abort();
      active.current = false;
      kernel.current = null;
      void runner.close().then(() => kernels.delete(runner), () => {});
    };
  }, [path, kernels]);

  async function run(index: number, source: string) {
    if (launch.current || disabled || !kernel.current) return;
    launch.current = true;
    setRunning(index);
    setError("");
    setOutputs((all) => ({ ...all, [index]: [] }));
    try {
      await kernel.current.run(path, document?.metadata?.kernelspec?.name, source, (entry) => {
        setOutputs((all) => ({ ...all, [index]: entry ? [...(all[index] ?? []), entry] : [] }));
      });
    } catch (e) {
      if (active.current) setError((e as Error).message);
    } finally {
      launch.current = false;
      if (active.current) setRunning(null);
    }
  }

  if (!document) return <span className={`p-4 text-sm ${error ? "text-blocked" : "text-ink-muted"}`}>{error || "Loading notebook…"}</span>;
  const language = document.metadata?.language_info?.name ?? document.metadata?.kernelspec?.language ?? "";
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
    <div className="mx-auto flex w-full max-w-[780px] flex-col gap-4 p-5">
      {error && <span className="text-sm text-blocked" role="alert">{error}</span>}
      {!document.cells.length && <span className="text-sm text-ink-muted">This notebook is empty.</span>}
      {document.cells.map((cell, index) => {
        const source = notebookText(cell.source);
        if (cell.cell_type === "markdown") return <Markdown key={index} text={source} />;
        const entries = outputs[index] ?? cell.outputs ?? [];
        return <div key={index} className="flex flex-col rounded-md border border-line bg-panel">
          {cell.cell_type === "code" && <div className="flex flex-row items-center justify-between gap-2 border-b border-line px-3 py-1.5">
            <span className="text-xs text-ink-muted">{language || "Code"}</span>
            {running === index ? <button type="button" className={cellButton} disabled={disabled} onClick={() => {
              void kernel.current?.interrupt().catch((e: Error) => { if (active.current) setError(e.message); });
            }}>Interrupt</button> : <button id={`notebook-run-${index}`} type="button" className={cellButton}
              disabled={disabled || running !== null || !source.trim()} onClick={() => void run(index, source)}>
              <Play size={12} /> Run cell
            </button>}
          </div>}
          <CodeSource source={source} language={cell.cell_type === "code" ? language : undefined} />
          {entries.length > 0 && <div id={`notebook-output-${index}`} className="flex min-w-0 flex-col border-t border-line bg-well px-3 py-2">
            {entries.map((output, i) => <Output key={i} output={output} />)}
          </div>}
        </div>;
      })}
    </div>
  </div>;
}

const cellButton = "flex flex-row items-center gap-1.5 rounded border border-line px-2 py-0.5 text-xs text-ink-soft hover:bg-well focus-visible:ring-2 focus-visible:ring-copper disabled:opacity-40";
