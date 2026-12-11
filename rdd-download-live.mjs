#!/usr/bin/env node
// rdd-download-live.mjs — pulls extractRoots at runtime from
// RDD_SOURCE_URLS (self-hosted table -> ActualMasterOogway/rdd -> rdd.weao.gg),
// falling back to the checked-in static table on any fetch/parse failure.
//
// Usage is identical to rdd-download.mjs.

import { parseArgs, run, HELP_TEXT } from "./rdd-core.mjs";
import { fetchLiveTables } from "./index.mjs";
import {
  extractRoots as STATIC_EXTRACT_ROOTS,
  binaryTypes as STATIC_BINARY_TYPES,
} from "./rdd-studio.static-tables.mjs";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP_TEXT);
    return;
  }

  let extractRootsTable = STATIC_EXTRACT_ROOTS;
  let binaryTypesTable = STATIC_BINARY_TYPES;

  try {
    console.log("Fetching live extractRoots table from upstream rdd source...");
    const live = await fetchLiveTables();
    if (!live.extractRoots.player || !live.extractRoots.studio) {
      throw new Error("live table missing player or studio category");
    }
    console.log("  using live table (matches current rdd upstream)");
    extractRootsTable = live.extractRoots;
    binaryTypesTable = live.binaryTypes;
  } catch (err) {
    console.warn(`  live fetch/parse failed (${err.message}); falling back to static table`);
  }

  await run({ args, extractRootsTable, binaryTypesTable });
}

main().catch((err) => {
  console.error("Failed:", err.message);
  process.exit(1);
});
