import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { RESULTS, type Sample } from "./perf";

// Prints the run's metrics as one table and keeps them as perf.json for the CI artifact.
export default function report() {
  if (!existsSync(RESULTS)) return;
  const rows: Sample[] = readFileSync(RESULTS, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  writeFileSync(RESULTS.replace(/-results\.jsonl$/, ".json"), JSON.stringify(rows, null, 2));
  console.log("\nperf (median ms vs budget)");
  for (const r of rows) {
    const flag = r.median > r.budget ? "OVER" : "ok";
    console.log(`  ${flag.padEnd(4)} ${r.metric.padEnd(26)} ${String(r.median).padStart(6)} / ${r.budget}  [${r.samples.join(", ")}]`);
  }
}
