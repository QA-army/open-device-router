// Summarize fixture-only captures once the normal timed measurements and cleanup have finished.
import {existsSync, readFileSync, readdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {frameProblem, pngSize} from "../../../dist/session/png.js";
import {isFixtureFirstFrame, redShare} from "../../../dist/bench/frames.js";

const root = process.env.ODR_SIMBENCH_CAPTURE_MAP;
const cards = [];
for (const entry of readdirSync(root, {withFileTypes: true})) {
  if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/i.test(entry.name)) continue;
  const directory = join(root, entry.name);
  const label = readFileSync(join(directory, "label"), "utf8");
  if (!/^(cold-\d+|warm|p\d+-\d+)$/.test(label)) continue;
  for (const phase of ["boot", "fixture"]) {
    const file = join(directory, phase + ".counts");
    if (!existsSync(file)) continue;
    const attempts = [];
    for (const line of readFileSync(file, "utf8").trim().split("\n")) {
      const match = /^(completed|failed|terminated) (\d+)$/.exec(line);
      if (match) attempts.push({capture: match[1], elapsed_s: Number(match[2])});
    }
    const record = {label, phase, attempts};
    const last = join(directory, phase + "-last.png");
    if (existsSync(last)) {
      const frame = readFileSync(last);
      const size = pngSize(frame);
      record.last = {
        width: size?.width, height: size?.height, usable: frameProblem(frame) === undefined,
        red_share: redShare(frame), fixture: isFixtureFirstFrame(frame),
      };
    }
    cards.push(record);
  }
}
writeFileSync(join(process.env.ODR_SIMBENCH_DIAGNOSTICS, "captures.json"), JSON.stringify(cards, null, 2) + "\n");
