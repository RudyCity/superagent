import fs from "node:fs";
import path from "node:path";
import { getPackageRootDir, getRootConfigDir } from "../config/paths.js";
import { bumpToolRegistryVersion } from "./toolRegistryVersion.js";

/**
 * Register plugin/dynamic-hook tools at startup only when a plugin root can
 * contribute one.
 *
 * `refreshDynamicHooks()` lives in `./index.js` and runs when that module is
 * imported, which also builds the full tool catalog (~90 MB). A session with no
 * plugin root has nothing to merge, so the catalog stays unloaded until the
 * first agent turn, where `Agent.getActiveTools()` imports the toolsets anyway.
 */
export async function bootstrapDynamicHooks(): Promise<void> {
  const roots = [
    path.join(process.cwd(), "plugins"),
    path.join(process.cwd(), "internal-hooks"),
    path.join(getRootConfigDir(), "plugins"),
  ];
  try {
    roots.push(path.join(getPackageRootDir(), "plugins"));
  } catch {
    // A missing package root must not block startup.
  }

  if (roots.some((root) => fs.existsSync(root))) {
    const { getPluginRoots } = await import("../plugins/host.js");
    if (getPluginRoots().length > 0) {
      // Importing the catalog runs `refreshDynamicHooks()` and its watchers.
      await import("./index.js");
      return;
    }
  }

  // The eager catalog import used to publish the initial registry generation.
  bumpToolRegistryVersion();
}
