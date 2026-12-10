export type Point = [x: number, y: number];

export type CanvasShape = { color: string; opacity?: number } & (
  | { kind: "rect"; x: number; y: number; width: number; height: number; radius?: number }
  | { kind: "circle"; x: number; y: number; radius: number }
  | { kind: "path"; points: readonly Point[]; stroke?: number }
  | { kind: "text"; x: number; y: number; text: string; size: number; align?: "start" | "center" | "end"; weight?: number }
);
