import { formatDateA } from "./utils/dateA.js";
import { formatDateB } from "./components/dateB.js";
import { formatDateC } from "./lib/format-date.js";

// Three call sites, one per legacy formatter — the migration surface.
export function renderAll(instant) {
  return [
    { caller: "utils/dateA", output: formatDateA(instant) },
    { caller: "components/dateB", output: formatDateB(instant) },
    { caller: "lib/format-date", output: formatDateC(instant) },
  ];
}
