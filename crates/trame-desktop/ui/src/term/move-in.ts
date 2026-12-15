import { appConfirm } from "./controls";
import { moveIntoTrame, TermError } from "./term-api";

// `view`: the window asking, where the confirmation shows (null: the main one)
export async function moveIn(opts: { session: string; card: string | null; title: string }, view: string | null = null) {
  try {
    return await moveIntoTrame(opts);
  } catch (error) {
    if (!(error instanceof TermError && error.info.code === "busy")) throw error;
    const confirmed = await appConfirm("It is in the middle of a turn. Stop it in the other terminal and resume it here?", "Move", view);
    return confirmed ? await moveIntoTrame({ ...opts, force: true }) : null;
  }
}
