import { execFileSync, spawnSync } from 'node:child_process';
import { constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN = 'codex-desktop-tokenplan';
const SELECTOR = `${PLUGIN}@tokenplan`;
const HASH = /^[0-9a-f]{64}$/;
const ROLLBACK_DIR = /^\.rollback-[A-Za-z0-9]+$/;
const PHASES = ['connecting', 'active', 'profile', 'plugin', 'market', 'files', 'rollback', 'applying'];
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

class CatalogUnavailable extends Error {}
class CodexRunning extends Error {}
class CodexMissing extends Error {}
class SetupFailure extends Error {
  constructor(message, code, previous) {
    super(message);
    this.code = code;
    this.previous = previous;
  }
}

// Only processes whose executable is inside the OpenAI.Codex package count;
// a separately installed ChatGPT.exe is left untouched and does not block setup.
export function matchingCodexProcesses(packageRoot, processes) {
  const normalize = value => value.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
  const root = normalize(typeof packageRoot === 'string' ? packageRoot : '');
  if (!root) return [];
  const names = [];
  for (const entry of Array.isArray(processes) ? processes : []) {
    if (!entry || typeof entry.name !== 'string' || typeof entry.path !== 'string') continue;
    const path = normalize(entry.path);
    if (!path.startsWith(`${root}\\`)) continue;
    // This Windows service starts before login and remains after Desktop exits.
    if (entry.sessionId === 0 && path === `${root}\\app\\resources\\codex-windows-sandbox-service.exe`) continue;
    const name = entry.name.replace(/\.exe$/i, '').replace(/[^0-9A-Za-z._-]/g, '').slice(0, 40);
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

function ps(env, command, extra = {}) {
  if (!env.SystemRoot) throw Error('SystemRoot is missing');
  return execFileSync(join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', command],
    { windowsHide: true, encoding: 'utf8', timeout: 60000, env: { ...env, ...extra } });
}
function defaultLocateCodex(env) {
  try {
    return ps(env, '[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-AppxPackage OpenAI.Codex).InstallLocation').trim();
  } catch {
    throw Error('Не удалось проверить установку Codex Desktop. Закройте Codex Desktop полностью и повторите установку или обновление.');
  }
}
// Only matching package processes leave PowerShell; unrelated process data stays local.
function defaultListProcesses(env, packageRoot, interactive) {
  // The main process and Chromium helpers share an executable. A windowless
  // tray instance still needs a quit request, so don't filter by window title.
  const command = String.raw`
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    $root = [IO.Path]::GetFullPath($env:TOKENPLAN_CODEX_PACKAGE_ROOT).TrimEnd([char]92) + [char]92
    $desktop = @(($root + 'app\ChatGPT.exe'), ($root + 'app\Codex.exe'))
    $session = (Get-Process -Id $PID).SessionId
    $apps = $null
    foreach ($process in Get-Process) {
      try { $path = $process.Path } catch { continue }
      if (!$path -or !$path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { continue }
      $identity = ''
      if ($env:TOKENPLAN_INTERACTIVE_CHECK -eq '1' -and $process.SessionId -eq $session -and $path -in $desktop) {
        $created = $process.StartTime.ToFileTimeUtc()
        if ($null -eq $apps) {
          $apps = @{}
          $filter = "SessionId=$session AND (Name='ChatGPT.exe' OR Name='Codex.exe')"
          Get-CimInstance Win32_Process -Filter $filter | ForEach-Object { $apps[[int]$_.ProcessId] = $_ }
        }
        $app = $apps[$process.Id]
        if ($app -and $app.ExecutablePath -eq $path -and $app.CommandLine -and $app.CommandLine -notmatch '(^|\s)"?--type\b') {
          $owner = Invoke-CimMethod -InputObject $app -MethodName GetOwnerSid
          if ($owner.ReturnValue -eq 0 -and $owner.Sid -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) {
            $identity = [string]$process.Id + [char]9 + $created
          }
        }
      }
      $process.ProcessName + [char]9 + $process.SessionId + [char]9 + $path + [char]9 + $identity
    }
  `;
  let output;
  try { output = ps(env, command, { TOKENPLAN_CODEX_PACKAGE_ROOT: packageRoot, TOKENPLAN_INTERACTIVE_CHECK: interactive ? '1' : '0' }); }
  catch { throw Error('Не удалось проверить запущенные приложения Codex Desktop. Закройте Codex Desktop полностью и повторите установку или обновление.'); }
  return output.split(/\r?\n/).flatMap(line => {
    const [name, session, path, pid, created] = line.split('\t');
    return name && path ? [{ name, sessionId: Number(session), path, desktopPid: Number(pid), created }] : [];
  });
}

function desktopIdentity(dir, processes) {
  const paths = ['ChatGPT.exe', 'Codex.exe'].map(name => join(dir, 'app', name).toLowerCase());
  const targets = processes.filter(p => p?.sessionId > 0 && paths.includes(p.path?.toLowerCase()) &&
    Number.isInteger(p.desktopPid) && p.desktopPid > 0 && p.desktopPid <= 0x7fffffff && /^[1-9]\d{0,17}$/.test(p.created));
  if (targets.length !== 1) return null;
  const [{ desktopPid, created }] = targets;
  const stamp = BigInt(created);
  return [desktopPid, BigInt.asIntN(32, stamp), stamp >> 32n].join(':');
}
function safeMessage(error) {
  const text = error instanceof Error && typeof error.message === 'string' ? error.message : '';
  return text.replace(/\s+/g, ' ').trim() || 'Операция Tokenplan не завершена. Закройте Codex Desktop полностью и повторите попытку.';
}
function parseJson(raw, message) {
  try { return JSON.parse(raw); } catch { throw Error(message); }
}

function isNewerRelease(candidate, previous) {
  const release = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
  if (!release.test(candidate) || !release.test(previous)) return false;
  const parts = candidate.split('.').map(Number), old = previous.split('.').map(Number);
  for (let i = 0; i < parts.length; i++) if (parts[i] !== old[i]) return parts[i] > old[i];
  return false;
}

export function runSetup(argv = process.argv.slice(2), options = {}) {
  const env = options.env ?? process.env;
  const io = options.io ?? {};
  const stage = options.stageDir ?? SCRIPT_DIR;
  const action = argv[0];
  const upgrade = action === 'upgrade' || action === 'check-auto';
  const automatic = argv[2] === 'auto';
  if (!['install', 'upgrade', 'uninstall', 'check', 'check-auto'].includes(action)) throw Error('Expected install or uninstall');
  if ((action === 'check-auto' && !automatic) || (automatic && (!upgrade || argv.length !== 5 || !isNewerRelease(argv[4], argv[3])))) {
    throw Error('Требуется более новая стабильная версия Tokenplan.');
  }
  const root = upgrade ? resolve(argv[1]) : stage;
  const marker = join(root, 'connected-profile.json');
  const home = resolve(env.CODEX_HOME ?? join(homedir(), '.codex'));
  const hasRecord = existsSync(marker);
  const retry = action === 'uninstall'
    ? 'Закройте Codex Desktop полностью и повторите удаление.'
    : 'Закройте Codex Desktop полностью и повторите установку или обновление.';

  function inspectCodex(required = true) {
    const fail = message => { if (required) throw Error(message); };
    let codex, dir;
    try { codex = io.locateCodex ? io.locateCodex() : defaultLocateCodex(env); }
    catch {
      fail('Не удалось проверить установку Codex Desktop. Закройте Codex Desktop полностью и повторите установку или обновление.');
      return { bin: null };
    }
    dir = typeof codex === 'string' ? codex.trim() : '';
    const bin = dir ? join(dir, 'app/resources/codex.exe') : '';
    if (!bin || !existsSync(bin)) {
      if (required) throw new CodexMissing('Установите Codex Desktop для текущего пользователя Windows и повторите установку.');
      return { bin: null };
    }
    const interactive = action === 'check' && argv.length === 2 && argv[1] === 'interactive';
    let processes;
    try { processes = io.listProcesses ? io.listProcesses(dir) : defaultListProcesses(env, dir, interactive); }
    catch {
      fail('Не удалось проверить запущенные приложения Codex Desktop. Закройте Codex Desktop полностью и повторите установку или обновление.');
      return { bin: null };
    }
    const running = matchingCodexProcesses(dir, processes);
    if (running.length) {
      if (interactive) {
        const target = desktopIdentity(dir, processes);
        if (target) (io.desktopTarget ?? console.log)(target);
      }
      const label = action === 'uninstall' ? 'удаление' : action === 'install' ? 'установку' : action === 'upgrade' ? 'обновление' : 'установку или обновление';
      throw new CodexRunning(`Codex Desktop запущен (${running.join(', ')}). Сохраните работу, полностью закройте Codex Desktop и повторите ${label}.`);
    }
    return { bin };
  }

  if (action === 'check') { inspectCodex(); return 0; }

  let state, originalRecord;
  if (hasRecord) {
    try { originalRecord = readFileSync(marker, 'utf8'); state = JSON.parse(originalRecord); }
    catch { throw Error('Повреждена запись установки Tokenplan.'); }
    if (!state || typeof state !== 'object') throw Error('Повреждена запись установки Tokenplan.');
  } else {
    state = { home, phase: 'connecting', files: [] };
  }
  if (upgrade && !hasRecord) throw Error('Нет подключённой установки Tokenplan.');
  if (state.home !== home) throw new SetupFailure('Tokenplan настроен для другого профиля Codex. Настройки не изменены.', 'OTHER_PROFILE');
  if (automatic && (state.phase !== 'active' || state.rollback !== undefined || state.cleanup !== undefined)) {
    throw Error('Установка Tokenplan не завершена.');
  }
  if (!PHASES.includes(state.phase) || !Array.isArray(state.files)) throw Error('Повреждена запись установки Tokenplan.');
  if (['rollback', 'applying'].includes(state.phase) && !upgrade) {
    throw new SetupFailure('Обновление Tokenplan не завершено. Закройте Codex Desktop полностью и повторно запустите тот же установщик.', 'RETRY_SAME');
  }
  if (action !== 'uninstall' && !['connecting', 'active', 'rollback', 'applying'].includes(state.phase)) {
    throw new SetupFailure('Сначала завершите удаление Tokenplan через список установленных приложений Windows. Затем запустите установку заново.', 'FINISH_UNINSTALL');
  }
  if (action === 'uninstall' && !hasRecord) return 0;
  const connected = state.phase !== 'connecting';
  const inspected = inspectCodex(!(action === 'uninstall' && state.phase === 'files'));
  const opts = { windowsHide: true, encoding: 'utf8', timeout: 60000 };
  const plugin = join(root, 'plugins', PLUGIN);
  const cli = join(plugin, 'dist', 'cli.js');
  const installedHud = join(home, 'tokenplan', 'hud', 'codex-hud.exe');
  const hudRelative = join('plugins', PLUGIN, 'dist', 'hud', 'codex-hud.exe');
  const retrySame = 'Подключение не завершено. Закройте Codex Desktop и повторно запустите тот же установщик Tokenplan.';

  function save(phase, files = state.files, cleanup = undefined, rollback = undefined) {
    const tmp = `${marker}.${randomUUID()}`;
    try {
      writeFileSync(tmp, JSON.stringify({ home, phase, files, cleanup, rollback }), { flag: 'wx', mode: 0o600 });
      renameSync(tmp, marker);
      Object.assign(state, { phase, files, cleanup });
      if (rollback === undefined) delete state.rollback; else state.rollback = rollback;
    } finally { rmSync(tmp, { force: true }); }
  }
  const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
  const hash = path => existsSync(path) ? digest(path) : null;
  function inventory(dir) {
    return readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => {
      const source = join(entry.parentPath, entry.name);
      return { path: relative(dir, source), hash: digest(source) };
    });
  }
  function pluginVersion(dir) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'plugins', PLUGIN, '.codex-plugin', 'plugin.json'), 'utf8'));
      if (!manifest || typeof manifest.version !== 'string' || !manifest.version) throw Error();
      return manifest.version;
    } catch { throw Error('Не удалось прочитать версию плагина Tokenplan в пакете.'); }
  }
  function checkedFile(path) {
    if (typeof path !== 'string' || !path || path.includes(':') || isAbsolute(path) || (sep === '\\' && path.includes('/'))
      || path.split(sep).some(part => !part || part === '.' || part === '..')) {
      throw Error('Недопустимый путь в журнале установки Tokenplan.');
    }
    const target = resolve(root, path);
    if (relative(root, target) !== path) throw Error('Недопустимый путь в журнале установки Tokenplan.');
    return target;
  }
  function validateManifest(files) {
    if (!Array.isArray(files)) throw Error('Повреждена запись установки Tokenplan.');
    const map = new Map();
    for (const file of files) {
      if (!file || typeof file !== 'object' || typeof file.path !== 'string' || typeof file.hash !== 'string'
        || !HASH.test(file.hash) || (file.inno !== undefined && typeof file.inno !== 'boolean') || map.has(file.path)) {
        throw Error('Повреждена запись установки Tokenplan.');
      }
      checkedFile(file.path);
      map.set(file.path, file);
    }
    return map;
  }
  function validatePending(rollback, priorFiles) {
    const prior = validateManifest(priorFiles), bad = 'Повреждены данные восстановления обновления Tokenplan.';
    if (!rollback || typeof rollback !== 'object' || typeof rollback.dir !== 'string' || !ROLLBACK_DIR.test(rollback.dir)
      || typeof rollback.previousVersion !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+-]{0,79}$/.test(rollback.previousVersion)
      || typeof rollback.needsRegister !== 'boolean' || !Array.isArray(rollback.changes) || !rollback.changes.length) throw Error(bad);
    const backup = join(root, rollback.dir), backupStat = lstatSync(backup, { throwIfNoEntry: false });
    if (dirname(backup) !== root || !backupStat || backupStat.isSymbolicLink() || !backupStat.isDirectory()) {
      throw Error('Резервная копия обновления Tokenplan отсутствует или заменена.');
    }
    const seen = new Set();
    for (let index = 0; index < rollback.changes.length; index++) {
      const change = rollback.changes[index];
      if (!change || typeof change !== 'object') throw Error(bad);
      const target = checkedFile(change.path);
      if (seen.has(change.path) || typeof change.newHash !== 'string' || !HASH.test(change.newHash) || change.oldHash === change.newHash
        || (change.oldHash !== null && (typeof change.oldHash !== 'string' || !HASH.test(change.oldHash)))) throw Error(bad);
      seen.add(change.path);
      const before = prior.get(change.path);
      if (change.oldHash === null) {
        if (!before && !target.startsWith(`${plugin}${sep}`)) throw Error(bad);
        continue;
      }
      if (!before || before.hash !== change.oldHash) throw Error(bad);
      const saved = join(backup, String(index)), savedStat = lstatSync(saved, { throwIfNoEntry: false });
      if (!savedStat || savedStat.isSymbolicLink() || !savedStat.isFile() || savedStat.nlink !== 1 || digest(saved) !== change.oldHash) {
        throw Error(`Резервная копия обновления Tokenplan повреждена или отсутствует: ${change.path}`);
      }
    }
    return backup;
  }
  function currentHash(path) {
    const file = checkedFile(path), parts = path.split(sep);
    let target = root;
    for (let index = 0; index < parts.length; index++) {
      target = join(target, parts[index]);
      const stat = lstatSync(target, { throwIfNoEntry: false });
      if (!stat) return null;
      if (stat.isSymbolicLink()) throw Error(`Путь установки содержит ссылку: ${path}`);
      if (index < parts.length - 1) {
        if (!stat.isDirectory()) throw Error(`Путь установки содержит не папку: ${path}`);
      } else if (!stat.isFile() || stat.nlink !== 1) throw Error(`Файл восстановления заменён другим объектом: ${path}`);
      else return digest(file);
    }
    return null;
  }

  function verifyAutomaticSource() {
    const invalid = 'Установка Tokenplan изменилась. Автоматическое обновление отменено.';
    const record = lstatSync(marker);
    if (!record.isFile() || record.nlink !== 1 || lstatSync(root).isSymbolicLink() ||
        readFileSync(marker, 'utf8') !== originalRecord || pluginVersion(root) !== argv[3] || pluginVersion(stage) !== argv[4]) {
      throw Error(invalid);
    }
    const prior = validateManifest(state.files);
    for (const path of ['runtime/node.exe', 'windows-setup.mjs', '.agents/plugins/marketplace.json',
      ...['.codex-plugin/plugin.json', 'dist/cli.js', 'dist/hud/codex-hud.exe', 'shim/codex.exe'].map(file => `plugins/${PLUGIN}/${file}`)]) {
      if (!prior.has(join(...path.split('/')))) throw Error(invalid);
    }
    for (const file of prior.values()) if (currentHash(file.path) !== file.hash) throw Error(invalid);
    if (!lstatSync(installedHud).isFile() || digest(installedHud) !== prior.get(hudRelative).hash ||
        (env.TOKENPLAN_NO_SHIM !== '1' && lstatSync(join(home, 'tokenplan', 'shim', `codex-${argv[4]}.exe`), { throwIfNoEntry: false }))) {
      throw Error(invalid);
    }
  }
  if (automatic) verifyAutomaticSource();
  if (action === 'check-auto') return 0;

  // Never recursively delete a journal path. Only our numbered, unchanged
  // copies belong to setup, even when resuming from another process.
  function discardCopies(backup, changes) {
    try {
      const dir = lstatSync(backup);
      if (!dir.isDirectory() || dir.isSymbolicLink()) throw Error();
      changes.forEach(({ oldHash }, index) => {
        if (!oldHash) return;
        const path = join(backup, String(index));
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (stat?.isFile() && stat.nlink === 1 && digest(path) === oldHash) unlinkSync(path);
      });
      rmdirSync(backup);
    } catch { (io.warn ?? console.warn)(`Не удалось полностью очистить папку резервной копии: ${backup}`); }
  }
  function recoverRollback() {
    if (state.phase !== 'rollback' || !state.rollback) throw Error('Нет незавершённого восстановления Tokenplan.');
    const pending = state.rollback, backup = validatePending(pending, state.files), plan = [];
    pending.changes.forEach((change, index) => {
      const current = currentHash(change.path);
      if (current === change.oldHash) return;
      if (current === null) { plan.push({ change, index, restore: true }); return; }
      if (current === change.newHash) { plan.push({ change, index, restore: change.oldHash !== null }); return; }
      throw Error(`Файл изменён после сбоя обновления Tokenplan: ${change.path}. Автоматическое восстановление остановлено.`);
    });
    for (const { change, index, restore } of plan) {
      const destination = checkedFile(change.path), current = currentHash(change.path);
      if (!restore) {
        if (current !== change.newHash) throw Error(`Файл изменён во время восстановления Tokenplan: ${change.path}`);
        unlinkSync(destination);
        continue;
      }
      if (current === change.oldHash) continue;
      if (current !== null && current !== change.newHash) throw Error(`Файл изменён во время восстановления Tokenplan: ${change.path}`);
      mkdirSync(dirname(destination), { recursive: true });
      const temporary = join(backup, `.restore-${randomUUID()}`);
      try {
        copyFileSync(join(backup, String(index)), temporary, fsConstants.COPYFILE_EXCL);
        if (digest(temporary) !== change.oldHash) throw Error(`Резервная копия обновления Tokenplan повреждена: ${change.path}`);
        renameSync(temporary, destination);
      } finally { rmSync(temporary, { force: true }); }
      if (currentHash(change.path) !== change.oldHash) throw Error(`Не удалось восстановить файл Tokenplan: ${change.path}`);
    }
    for (const change of pending.changes) {
      const current = currentHash(change.path);
      if (change.oldHash === null ? current !== null : current !== change.oldHash) {
        throw Error(`Восстановление файла Tokenplan не подтверждено: ${change.path}`);
      }
    }
    if (pending.needsRegister) {
      if (pluginVersion(root) !== pending.previousVersion) throw Error('Версия восстановленной копии Tokenplan не совпадает с прежней.');
      register(pending.previousVersion);
    }
    save('active', state.files);
    discardCopies(backup, pending.changes);
  }

  function removeUpgradeFiles() {
    for (const { path, hash, inno } of state.files) {
      if (inno) continue;
      const file = resolve(root, path);
      if (relative(root, file) !== path || !file.startsWith(plugin + sep) || path.includes(':')) {
        throw Error('Недопустимый путь в списке файлов обновления.');
      }
      if (!existsSync(file)) continue;
      for (let dir = dirname(file); dir !== root; dir = dirname(dir)) {
        if (lstatSync(dir).isSymbolicLink()) throw Error('Папка обновления заменена ссылкой.');
      }
      if (!lstatSync(file).isFile()) throw Error('Файл обновления заменён другим объектом.');
      if (digest(file) !== hash) continue;
      unlinkSync(file);
      for (let dir = dirname(file); dir !== plugin; dir = dirname(dir)) {
        try { rmdirSync(dir); } catch (error) {
          if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') break;
          throw error;
        }
      }
    }
    unlinkSync(marker);
  }
  if (action === 'uninstall' && state.phase === 'files') { removeUpgradeFiles(); return 0; }

  const rawRun = io.runCodex ?? (args => execFileSync(inspected.bin, ['plugin', ...args], opts));
  const run = (...args) => {
    try {
      const output = rawRun(args);
      return typeof output === 'string' ? output : String(output ?? '');
    } catch { throw new SetupFailure(`Codex Desktop не завершил операцию с плагином. ${retry}`, 'CODEX_FAILED'); }
  };
  const rawConfigure = io.configure ?? ((name, info) => spawnSync(info.runtime, [info.cli, name], {
    stdio: 'inherit', windowsHide: true, env: { ...env, TOKENPLAN_SETUP_REPORT: '1', TOKENPLAN_REQUIRE_PROFILE: connected ? '1' : '0',
      TOKENPLAN_SETUP_AUTO: info.automatic ? JSON.stringify(info.automatic) : '',
      TOKENPLAN_SETUP_INTERACTIVE: info.interactive ? '1' : '0',
      TOKENPLAN_RESUME_LOGIN: hasRecord && state.phase === 'connecting' && name === 'install' ? '1' : '0' },
  }).status);
  function configure(name, auto) {
    let status;
    const interactive = name === 'install' && argv[2] === 'interactive';
    try { status = rawConfigure(name, { runtime: join(root, 'runtime', 'node.exe'), cli, root, connected, interactive,
      ...(auto && { automatic: auto }) }); }
    catch { status = null; }
    if (name === 'install' && status === 21) throw new CatalogUnavailable('Нет доступных моделей Tokenplan.');
    if (status !== 0) throw Error(`Tokenplan: ${name === 'install' ? 'подключение' : 'удаление'} не завершено. ${retry}`);
  }

  let added = false;
  function register(expected) {
    const raw = run('add', SELECTOR, '--json');
    added = true;
    const result = parseJson(raw, `Codex Desktop вернул неожиданный ответ при регистрации плагина. ${retry}`);
    if (!result || result.pluginId !== SELECTOR || result.version !== expected || typeof result.installedPath !== 'string') {
      throw Error('Версия в Codex отличается от установщика.');
    }
    // A cached copy with the right version can still contain stale UI metadata.
    const icons = readdirSync(plugin, { recursive: true }).filter(path => /\.(svg|png|ico|webp)$/i.test(path));
    for (const file of ['.codex-plugin/plugin.json', ...icons, 'dist/cli.js', 'dist/hud/codex-hud.exe', 'shim/codex.exe']) {
      let actual;
      try { actual = readFileSync(join(result.installedPath, file)); }
      catch { throw Error(`Codex: не совпадает ${file}`); }
      if (!actual.equals(readFileSync(join(plugin, file)))) throw Error(`Codex: не совпадает ${file}`);
    }
  }

  let market;
  if (action !== 'uninstall' || state.phase !== 'files') {
    // Codex CLI requires an existing CODEX_HOME, even to list marketplaces.
    if (action === 'install' && !hasRecord) mkdirSync(home, { recursive: true });
    const raw = run('marketplace', 'list', '--json');
    const listed = parseJson(raw, `Codex Desktop вернул неожиданный список источников плагинов. ${retry}`);
    if (!listed || !Array.isArray(listed.marketplaces)) throw Error(`Codex Desktop вернул неожиданный список источников плагинов. ${retry}`);
    market = listed.marketplaces.find(entry => entry && entry.name === 'tokenplan');
    if (market && (typeof market.root !== 'string' || realpathSync.native(market.root) !== realpathSync.native(root))) {
      throw new SetupFailure('Уже подключён другой источник Tokenplan. Настройки не изменены.', 'MARKET_CONFLICT');
    }
  }

  function disconnect() {
    const profile = join(home, 'tokenplan.config.toml'), backup = `${profile}.bak`;
    const key = join(home, 'tokenplan', 'credential.json');
    if (state.phase === 'connecting') {
      // An interrupted install can have a device before the journal is active.
      if (existsSync(key)) throw new SetupFailure('Подключение было прервано. Завершите его тем же установщиком перед удалением.', 'RETRY_SAME');
      save('plugin');
    }
    if (state.phase === 'active') {
      const managed = digest(profile), original = hash(backup);
      save('active'); // Prove the journal can be replaced before revoking the device.
      configure('uninstall');
      save('profile', state.files, { managed, original, credential: hash(key) });
    }
    if (state.phase === 'profile') {
      const { managed, original, credential } = state.cleanup;
      const current = hash(profile), restored = current === original && !existsSync(backup);
      if (!restored && (current !== managed || hash(backup) !== original)) throw Error('Профиль или резервная копия изменились во время удаления.');
      if (existsSync(key)) {
        if (digest(key) !== credential) throw Error('Данные подключения изменились во время удаления.');
        unlinkSync(key);
      } else if (credential === null) {
        const marker = join(dirname(key), 'signed-out');
        if (existsSync(marker) && readFileSync(marker, 'utf8') === 'tokenplan-signed-out-v1\n') unlinkSync(marker);
      }
      if (!restored) {
        if (original === null) unlinkSync(profile);
        else renameSync(backup, profile);
      }
      try { rmdirSync(dirname(key)); } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      }
      save('plugin');
    }
    if (state.phase === 'plugin') {
      if (market) run('remove', SELECTOR);
      save('market');
    }
    if (state.phase === 'market') {
      if (market) run('marketplace', 'remove', 'tokenplan');
      save('files');
    }
    removeUpgradeFiles();
  }

  // An interrupted login or profile activation may already have changed the
  // user profile. Resume only from the same package and exact installed bytes.
  if (action !== 'uninstall' && hasRecord && ['connecting', 'applying'].includes(state.phase)) {
    if (!upgrade && !argv[1]) throw new SetupFailure(retrySame, 'RETRY_SAME');
    const applying = state.phase === 'applying';
    const expected = validateManifest(state.files);
    const backup = applying ? validatePending(state.rollback, state.files) : null;
    const incoming = validateManifest(inventory(upgrade ? stage : resolve(argv[1])));
    if (!applying && incoming.size !== expected.size) throw new SetupFailure(retrySame, 'RETRY_SAME');
    if (applying) {
      if (!market) throw Error('Не найден подключённый источник Tokenplan.');
      for (const { path, newHash } of state.rollback.changes) {
        if (incoming.get(path)?.hash !== newHash) throw new SetupFailure(retrySame, 'RETRY_SAME');
        expected.set(path, { path, hash: newHash, inno: expected.get(path)?.inno === true });
      }
    }
    for (const { path, hash } of incoming.values()) if (expected.get(path)?.hash !== hash) throw new SetupFailure(retrySame, 'RETRY_SAME');
    for (const { path, hash } of expected.values()) {
      if (currentHash(path) !== hash) throw Error(`Файл изменён после прерывания установки Tokenplan: ${path}`);
    }
    try {
      if (!market) run('marketplace', 'add', root);
      register(pluginVersion(stage));
      configure('install');
    } catch (error) {
      if (error instanceof CatalogUnavailable || error instanceof SetupFailure) throw error;
      throw Error(`${safeMessage(error)} ${retrySame}`);
    }
    const copies = state.rollback?.changes;
    try { save('active', [...expected.values()]); } catch {
      throw new SetupFailure(retrySame, 'RETRY_SAME');
    }
    if (backup) discardCopies(backup, copies);
    return 0;
  }

  if (upgrade) {
    if (state.phase === 'rollback') {
      try { recoverRollback(); } catch (error) {
        throw Error(`Не удалось восстановить предыдущую версию Tokenplan: ${safeMessage(error)} Закройте Codex Desktop, устраните причину и повторите установку; установщик продолжит восстановление из резервной копии.`);
      }
    }
    if (!market) throw Error('Не найден подключённый источник Tokenplan.');
    const version = pluginVersion(stage), priorFiles = state.files, owned = validateManifest(priorFiles), incoming = inventory(stage), changes = [];
    for (const { path, hash } of incoming) {
      const destination = checkedFile(path), old = owned.get(path);
      if (!old && !destination.startsWith(`${plugin}${sep}`)) throw Error(`Неизвестный компонент: ${path}`);
      const oldHash = currentHash(path);
      if (oldHash !== null && oldHash !== old?.hash) throw Error(`Файл не принадлежит установщику или изменён: ${path}`);
      if (oldHash === hash) continue;
      owned.set(path, { path, hash, inno: old?.inno === true });
      changes.push({ path, oldHash, newHash: hash });
    }
    const previous = pluginVersion(root);
    if (!changes.length) {
      if (automatic) throw Error('Версия Tokenplan уже изменилась.');
      try {
        register(version);
        configure('install');
      } catch (error) {
        try { register(previous); } catch (failure) {
          throw new AggregateError([error, failure],
            `Обновление Tokenplan не завершено: ${safeMessage(error)} Не удалось вернуть регистрацию предыдущей версии в Codex Desktop: ${safeMessage(failure)} Закройте Codex Desktop и повторите установку.`);
        }
        if (error instanceof CatalogUnavailable) throw new CatalogUnavailable('Нет доступных моделей Tokenplan. Предыдущая версия Tokenplan сохранена. Повторите установку, когда модели станут доступны.');
        throw new SetupFailure(`${safeMessage(error)} Предыдущая версия Tokenplan сохранена. Закройте Codex Desktop и повторите установку.`,
          error instanceof SetupFailure ? error.code : undefined, 'UNCHANGED');
      }
      return 0;
    }
    const backup = mkdtempSync(join(root, '.rollback-'));
    const rollback = {
      dir: basename(backup), previousVersion: previous, needsRegister: false,
      changes: changes.map(({ path, oldHash, newHash }) => ({ path, oldHash, newHash })),
    };
    let pending = false, beforeProfile, activation;
    const profile = join(home, 'tokenplan.config.toml');
    try {
      for (let index = 0; index < changes.length; index++) {
        const change = changes[index];
        if (change.oldHash === null) continue;
        const saved = join(backup, String(index));
        copyFileSync(join(root, change.path), saved, fsConstants.COPYFILE_EXCL);
        if (digest(saved) !== change.oldHash) throw Error(`Не удалось сохранить резервную копию: ${change.path}`);
      }
      if (automatic) {
        inspectCodex();
        verifyAutomaticSource();
      }
      save('rollback', priorFiles, undefined, rollback);
      pending = true;
      for (const change of changes) {
        const destination = checkedFile(change.path);
        if (currentHash(change.path) !== change.oldHash) throw Error(`Файл изменился во время обновления Tokenplan: ${change.path}`);
        mkdirSync(dirname(destination), { recursive: true });
        const temporary = join(backup, `.new-${randomUUID()}`);
        try {
          copyFileSync(join(stage, change.path), temporary, fsConstants.COPYFILE_EXCL);
          if (digest(temporary) !== change.newHash) throw Error(`Не удалось записать файл обновления: ${change.path}`);
          if (currentHash(change.path) !== change.oldHash) throw Error(`Файл изменился во время обновления Tokenplan: ${change.path}`);
          renameSync(temporary, destination);
        } finally { rmSync(temporary, { force: true }); }
      }
      if (automatic) inspectCodex();
      save('rollback', priorFiles, undefined, { ...rollback, needsRegister: true });
      register(version);
      beforeProfile = hash(profile);
      save('applying', priorFiles, undefined, state.rollback);
      if (automatic) {
        inspectCodex();
        const shim = join('plugins', PLUGIN, 'shim', 'codex.exe');
        const hudChange = changes.findIndex(change => change.path === hudRelative);
        const prior = validateManifest(priorFiles);
        // Even a killed child may already have changed the picker or the HUD.
        activation = {
          previous, hudHash: prior.get(hudRelative).hash, shimHash: prior.get(shim).hash,
          priorHud: hudChange === -1 ? join(root, hudRelative) : join(backup, String(hudChange)),
        };
        configure('install', activation);
        inspectCodex();
        // The CLI leaves TOML, credentials and catalog untouched. If this
        // commit fails, restore the picker and HUD before the program files.
        save('active', [...owned.values()]);
      } else configure('install');
    } catch (error) {
      if (!pending) {
        discardCopies(backup, changes);
        throw error;
      }
      // An interrupted CLI may not have run its own undo. Do not downgrade
      // the program under a profile that already points at the new version.
      if (!automatic && state.phase === 'applying' && hash(profile) !== beforeProfile) throw new SetupFailure(retrySame, 'RETRY_SAME');
      if (activation) {
        try {
          configure('install', { ...activation, restore: true });
          if (!lstatSync(installedHud).isFile() || digest(installedHud) !== activation.hudHash) throw Error();
        } catch {
          // Keep the new CLI, applying journal and all verified backups for
          // a retry. Restoring just the package would strand the new picker.
          throw new SetupFailure(retrySame, 'RETRY_SAME');
        }
      }
      try {
        if (state.phase === 'applying') save('rollback', priorFiles, undefined, state.rollback);
        recoverRollback();
      } catch (failure) {
        throw new AggregateError([error, failure],
          `Обновление Tokenplan не завершено: ${safeMessage(error)} Восстановить предыдущую версию полностью не удалось: ${safeMessage(failure)} Закройте Codex Desktop, устраните причину и повторите установку; установщик продолжит восстановление из резервной копии.`);
      }
      if (error instanceof CatalogUnavailable) throw new CatalogUnavailable('Нет доступных моделей Tokenplan. Предыдущая версия Tokenplan восстановлена. Повторите установку, когда модели станут доступны.');
      throw new SetupFailure(`${safeMessage(error)} Предыдущая версия Tokenplan восстановлена. Закройте Codex Desktop и повторите установку.`,
        error instanceof SetupFailure ? error.code : undefined, 'RESTORED');
    }
    // The CLI has committed the new profile. Rolling back the package alone
    // would leave it pointing at a different version of the picker.
    try { if (!automatic) save('active', [...owned.values()]); } catch {
      throw new SetupFailure('Не удалось записать результат обновления. Закройте Codex Desktop и повторно запустите тот же установщик Tokenplan.', 'RETRY_SAME');
    }
    discardCopies(backup, changes);
  } else if (action === 'uninstall') {
    disconnect();
  } else if (action === 'install') {
    if (!connected) {
      if (typeof argv[1] !== 'string' || !argv[1]) throw Error('Не указана папка установленных файлов Tokenplan.');
      state.files = inventory(resolve(argv[1])).map(file => ({ ...file, inno: true }));
      for (const { path, hash } of state.files) {
        if (currentHash(path) !== hash) throw Error(`Не установлен или изменён файл: ${path}`);
      }
      writeFileSync(marker, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    }
    let createdMarket = false, beforeLogin;
    try {
      if (!market) {
        run('marketplace', 'add', root);
        createdMarket = true;
      }
      register(pluginVersion(stage));
      if (!connected) {
        beforeLogin = ['tokenplan/credential.json', 'tokenplan.config.toml', 'config.toml']
          .map(name => join(home, name)).map(path => ({ path, original: hash(path) }));
      }
      configure('install');
    } catch (error) {
      // The CLI can exit between atomic writes without running its undo.
      // Keep the connecting journal and registration for the same installer.
      if (beforeLogin?.some(({ path, original }) => hash(path) !== original)) throw new SetupFailure(retrySame, 'RETRY_SAME');
      if (!connected) save(createdMarket ? (added ? 'plugin' : 'market') : 'files');
      if (createdMarket) {
        if (added) {
          run('remove', SELECTOR);
          if (!connected) save('market');
        }
        run('marketplace', 'remove', 'tokenplan');
      }
      if (!connected) unlinkSync(marker);
      throw error;
    }
    if (!connected) {
      try { save('active'); } catch {
        throw new SetupFailure('Не удалось записать результат подключения. Закройте Codex Desktop и повторно запустите тот же установщик Tokenplan.', 'RETRY_SAME');
      }
    }
  }
  return 0;
}

export function main(argv = process.argv.slice(2), options = {}) {
  const io = options.io ?? {};
  if (argv[0] === 'check') {
    try { runSetup(argv, options); return 0; }
    catch (error) { return error instanceof CodexRunning ? 1 : error instanceof CodexMissing ? 2 : 3; }
  }
  try {
    runSetup(argv, options);
    return 0;
  } catch (error) {
    const code = error instanceof SetupFailure ? error.code :
      error instanceof CodexRunning ? 'CODEX_RUNNING' : error instanceof AggregateError ? 'ROLLBACK_FAILED' : undefined;
    const lines = [`Tokenplan: ${safeMessage(error)}`];
    if (code) lines.push(`TOKENPLAN_SETUP=${code}`);
    if (error instanceof SetupFailure && error.previous) lines.push(`TOKENPLAN_STATE=${error.previous}`);
    (io.error ?? console.error)(lines.join('\n'));
    return error instanceof CatalogUnavailable ? 21 : 1;
  }
}

const isEntryPoint = (() => {
  try { return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]); }
  catch { return false; }
})();
if (isEntryPoint) process.exitCode = main(process.argv.slice(2));
