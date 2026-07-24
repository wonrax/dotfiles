import { createContext } from "react";
import type { BgTask } from "./parse";

/** opens a subagent or background task in the side sheet; absent where nothing can show one */
export const OpenBgTask = createContext<((task: BgTask) => void) | null>(null);
/** the tasks of the visit a transcript is rendering, for a call to find the one it started */
export const VisitTasks = createContext<BgTask[] | null>(null);

/** the address of the visit's log, for a call to fetch the rest of an output that was sent cut */
export const VisitLogPath = createContext<string | null>(null);

/** the top edge of the note box, where a visit shows what it has in the background */
export const NoteBoxSlot = createContext<HTMLElement | null>(null);
