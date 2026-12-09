// Opt-in ESM spy automocks.
//
// Import this module as the FIRST import of a test file when that file spies on
// one of these modules with `vi.spyOn(...)` or asserts on it with
// `vi.mocked(...)` / `expect(module.export)`:
//
//   import "./mocks/optionalEsmSpies.js";
//
// Keeping the automocks out of tests/setup.ts saves their registration cost in
// every worker that runs a file which never touches them, while files that need
// them keep the exact previous behavior. `{ spy: true }` preserves the original
// implementation and only wraps the exports, so importing this module in a file
// that never spies on the module is behaviorally transparent too.
import { vi } from "vitest";

vi.mock("execa", { spy: true });
vi.mock("ink", { spy: true });
vi.mock("react", { spy: true });
vi.mock("ai", { spy: true });
vi.mock("fast-glob", { spy: true });
vi.mock("child_process", { spy: true });
vi.mock("node:child_process", { spy: true });
