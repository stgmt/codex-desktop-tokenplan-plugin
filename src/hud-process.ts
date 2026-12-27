export function isHudRunning(pid: string, exe: string, windowsCommand: (command: string) => string): boolean {
  if (!/^[1-9]\d{0,9}$/.test(pid) || Number(pid) > 0x7fffffff) throw new Error("Не удалось определить владельца панели.");
  // Windows PowerShell exits 1 even with SilentlyContinue for a missing PID.
  // Only an explicit process-not-found result permits replacing the panel.
  const path = windowsCommand(`try {
    $owner = Get-Process -Id ${pid} -ErrorAction Stop
  } catch {
    if ($_.FullyQualifiedErrorId -ne 'NoProcessFoundForGivenId,Microsoft.PowerShell.Commands.GetProcessCommand') { throw }
    'absent'
    return
  }
  $owner.Path`);
  if (path === "absent") return false;
  if (!path) throw new Error("Не удалось определить владельца панели.");
  if (path.toLowerCase() !== exe.toLowerCase()) throw new Error("Запущена другая панель. Tokenplan не будет её останавливать.");
  return true;
}
