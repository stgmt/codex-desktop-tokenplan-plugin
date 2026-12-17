export interface HudProcess {
  running(): Promise<boolean>;
  stop(): Promise<void>;
  start(): Promise<void>;
  fingerprint(): Promise<string>;
}

export async function activateHud(process: HudProcess, replace: () => Promise<void>, undo: Array<() => Promise<void>>) {
  if (await process.running()) {
    const previous = await process.fingerprint();
    // Restart last, after restoring the old executable, picker and credentials.
    undo.unshift(async () => {
      if (await process.fingerprint() !== previous) throw new Error("Прежний файл панели не восстановлен. Повторный запуск отменён.");
      if (!await process.running()) await process.start();
    });
    await process.stop();
  }
  await replace();
  undo.push(async () => { if (await process.running()) await process.stop(); });
  await process.start();
}
