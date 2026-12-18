import { resolve } from "node:path";

// Only the installer runs the CLI with this private runtime. A standalone
// repository checkout uses the system node command as documented.
export function nodeCommand(cliPath: string): string {
  const runtime = resolve(cliPath, "../../../../runtime/node.exe");
  return process.platform === "win32" && runtime.toLowerCase() === process.execPath.toLowerCase() ? process.execPath : "node";
}
