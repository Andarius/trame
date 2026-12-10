import { RichBlock } from "../md/RichBlock";
import type { Block } from "../api";
import { blockOf } from "./index";
import { PluginSlot } from "./PluginSlot";
import type { PluginBlockData } from "./types";
import type { ChangeBlock } from "../page/useBlockDoc";
import { openPluginSettings, usePluginEnabled } from "./web-api-state";

type OwnedBlock = NonNullable<ReturnType<typeof blockOf>>;

type Props = { block: PluginBlockData; index: number; changeBlock: ChangeBlock };

export function PluginBlockView(props: Props) {
  const { block } = props;
  const definition = blockOf(block.type);
  return definition ? <RegisteredBlock {...props} definition={definition} />
    : <RichBlock kind={block.type} source={JSON.stringify(block, null, 2)} />;
}

function RegisteredBlock({ definition, block, index, changeBlock }: Props & { definition: OwnedBlock }) {
  const enabled = usePluginEnabled(definition.plugin);
  const change = (apply: (blocks: Block[], at: number) => Block[]) => void changeBlock(index, apply);
  return <PluginSlot key={definition.plugin} id={definition.plugin}>
    <definition.View block={block} enabled={enabled} onOpenSettings={() => openPluginSettings(definition.plugin)}
      onPatch={(patch) => change((blocks, at) => blocks.map((b, i) =>
        i === at ? { ...b, ...patch, type: block.type, id: block.id } as Block : b))}
      onRemove={() => change((blocks, at) => blocks.filter((_, i) => i !== at))}
      onInsert={(where) => {
        const id = Math.random().toString(36).slice(2);
        const next = { ...definition.create(), type: definition.type, id } as Block;
        change((blocks, at) => {
          if (blocks.some((b) => "id" in b && b.id === id)) throw new Error("Duplicate block id");
          const pos = where === "above" ? at : at + 1;
          return [...blocks.slice(0, pos), next, ...blocks.slice(pos)];
        });
        return id;
      }} />
  </PluginSlot>;
}
