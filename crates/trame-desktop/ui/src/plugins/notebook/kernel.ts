import { jsonBody, PROXY, request, type NotebookOutput } from "./api";

type KernelMessage = {
  header?: { msg_type?: string };
  parent_header?: { msg_id?: string };
  content?: NotebookOutput & { execution_state?: string; status?: string; wait?: boolean };
};
type ShowOutput = (output: NotebookOutput | null) => void;

function messageId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function execute(path: string, code: string, show: ShowOutput, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const session = messageId();
    const id = messageId();
    const socket = new WebSocket(`${path}/channels?session_id=${session}`);
    const timer = setTimeout(() => finish(new Error("Timed out connecting to the Jupyter kernel.")), 25_000);
    let idle = false;
    let reply: NotebookOutput | null | undefined;
    let clearOnOutput = false;
    let sawError = false;
    const cancelled = () => finish(new Error("Kernel closed."));
    function finish(error?: Error) {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancelled);
      socket.onopen = socket.onclose = socket.onerror = socket.onmessage = null;
      socket.close();
      if (error) reject(error);
      else resolve();
    }
    signal.addEventListener("abort", cancelled, { once: true });
    socket.onopen = () => {
      clearTimeout(timer);
      try {
        socket.send(JSON.stringify({
          channel: "shell",
          header: { msg_id: id, msg_type: "execute_request", username: "trame", session, date: new Date().toISOString(), version: "5.3" },
          parent_header: {},
          metadata: {},
          content: { code, silent: false, store_history: true, user_expressions: {}, allow_stdin: false, stop_on_error: true },
          buffers: [],
        }));
      } catch {
        finish(new Error("Could not send code to the Jupyter kernel."));
      }
    };
    socket.onerror = () => finish(new Error("Could not connect to the Jupyter kernel."));
    socket.onclose = () => finish(new Error("Jupyter kernel disconnected."));
    socket.onmessage = ({ data }) => {
      if (typeof data !== "string") return;
      let message: KernelMessage;
      try {
        message = JSON.parse(data) as KernelMessage;
      } catch {
        return;
      }
      if (message?.parent_header?.msg_id !== id || !message.content) return;
      const type = message.header?.msg_type;
      const content = message.content;
      if (type === "status") idle ||= content.execution_state === "idle";
      else if (type === "execute_reply") {
        if (content.status === "abort" || content.status === "aborted") {
          finish(new Error("Cell execution was aborted."));
          return;
        }
        reply = content.status === "error" ? { ...content, output_type: "error" } : null;
      } else if (type === "clear_output") {
        clearOnOutput = !!content.wait;
        if (!clearOnOutput) show(null);
      } else if (type === "stream" || type === "display_data" || type === "execute_result" || type === "error") {
        if (clearOnOutput) show(null);
        clearOnOutput = false;
        sawError ||= type === "error";
        show({ ...content, output_type: type });
      }
      if (idle && reply !== undefined) {
        if (!sawError && reply) show(reply);
        finish();
      }
    };
  });
}

export class NotebookKernel {
  #path?: Promise<string>;
  #shutdown?: Promise<void>;
  #lifetime = new AbortController();

  async run(notebook: string, name: string | undefined, code: string, show: ShowOutput) {
    const signal = this.#lifetime.signal;
    signal.throwIfAborted();
    this.#path ??= this.#start(notebook, name).catch((error) => {
      this.#path = undefined;
      throw error;
    });
    await execute(await this.#path, code, show, signal);
  }

  async interrupt() {
    if (this.#path) await request(`${await this.#path}/interrupt`, { method: "POST" });
  }

  close() {
    this.#lifetime.abort();
    this.#shutdown ??= this.#path?.then(async (path) => {
      const response = await fetch(path, { method: "DELETE" });
      if (!response.ok && response.status !== 404) throw new Error(`Could not shut down Jupyter kernel (HTTP ${response.status}).`);
    }, () => {}).catch((error) => {
      this.#shutdown = undefined;
      throw error;
    }) ?? Promise.resolve();
    return this.#shutdown;
  }

  async #start(notebook: string, name?: string) {
    const response = await request(`${PROXY}/api/kernels`, jsonBody({ name, path: notebook.split("/").slice(0, -1).join("/") }));
    const { id } = await response.json() as { id?: string };
    if (!id) throw new Error("Jupyter did not return a kernel ID.");
    return `${PROXY}/api/kernels/${encodeURIComponent(id)}`;
  }
}
