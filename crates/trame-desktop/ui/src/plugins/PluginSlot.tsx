import { Component, type ReactNode } from "react";
import { registry } from "./index";

export function NeedsWeb({ id, reason }: { id: string; reason: string }) {
  return <div className="m-3 flex shrink-0 flex-col gap-1 rounded-lg border border-line bg-panel px-4 py-3">
    <span className="text-sm font-semibold">{id} needs the web UI</span>
    <span className="text-xs text-ink-muted">{reason}</span>
  </div>;
}

export class PluginSlot extends Component<{ id: string; children: ReactNode }, { error: string }> {
  state = { error: "" };
  static getDerivedStateFromError(error: unknown) { return { error: String(error) }; }
  render() {
    const reason = registry.failures.get(this.props.id) || this.state.error;
    return reason ? <NeedsWeb id={this.props.id} reason={reason} /> : this.props.children;
  }
}
