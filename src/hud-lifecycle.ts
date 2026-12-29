export function hudEnvironment(inherited: NodeJS.ProcessEnv, home: string, picker: string | null): NodeJS.ProcessEnv {
  // Windows broadcasts the new user environment but cannot update the
  // running installer's copy. Its children would still launch the old shim.
  const env = { ...inherited };
  for (const key of Object.keys(env)) {
    if (/^(CODEX_CLI_PATH|CODEX_HOME|TOKENPLAN_HUD_LAUNCH)$/i.test(key)) delete env[key];
  }
  env.CODEX_HOME = home;
  if (picker) env.CODEX_CLI_PATH = picker;
  return env;
}

export interface HudProcess {
  running(): Promise<boolean>;
  stop(): Promise<void>;
  start(): Promise<void>;
  fingerprint(): Promise<string>;
}

export async function activateHud(process: HudProcess, replace: () => Promise<void>, undo: Array<() => Promise<void>>,
                                  launch: "start" | "keep-closed" = "start") {
  if (launch === "keep-closed") {
    // The launcher opens Codex as well as the panel. Do not start it on rollback either.
    await process.stop();
    await replace();
    return;
  }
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
