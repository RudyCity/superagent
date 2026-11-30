import { spawnSync } from "node:child_process";

type SkipContext = { skip: (note?: string) => void };

const executableCache = new Map<string, boolean>();
const pythonModuleCache = new Map<string, boolean>();

function isMissingBinary(error: Error): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function hasExecutable(name: string): boolean {
  const cached = executableCache.get(name);
  if (cached !== undefined) return cached;
  let present = false;
  for (const flag of ["-version", "--version"]) {
    const result = spawnSync(name, [flag], { stdio: "ignore", windowsHide: true, timeout: 15000 });
    if (!result.error) {
      present = true;
      break;
    }
    if (!isMissingBinary(result.error)) {
      present = true;
      break;
    }
  }
  executableCache.set(name, present);
  return present;
}

export function hasPythonModule(moduleName: string): boolean {
  const cached = pythonModuleCache.get(moduleName);
  if (cached !== undefined) return cached;
  const probe = `import importlib.util,sys;sys.exit(0 if importlib.util.find_spec(${JSON.stringify(moduleName)}) else 1)`;
  const result = spawnSync("python", ["-c", probe], { stdio: "ignore", windowsHide: true, timeout: 20000 });
  const present = !result.error && result.status === 0;
  pythonModuleCache.set(moduleName, present);
  return present;
}

export function skipIfMissing(ctx: SkipContext, names: string[]): void {
  const missing = names.filter((name) => !hasExecutable(name));
  if (missing.length > 0) {
    ctx.skip(`missing external executable(s): ${missing.join(", ")}`);
  }
}

export function skipIfMissingPythonModules(ctx: SkipContext, modules: string[]): void {
  const missing = modules.filter((name) => !hasPythonModule(name));
  if (missing.length > 0) {
    ctx.skip(`missing host Python module(s): ${missing.join(", ")}`);
  }
}
