import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const stage = dirname(fileURLToPath(import.meta.url));
const upgrade = process.argv[2] === 'upgrade';
const root = upgrade ? resolve(process.argv[3]) : stage;
const marker = join(root, 'connected-profile.json');
const home = resolve(process.env.CODEX_HOME ?? join(homedir(), '.codex'));
const connected = existsSync(marker);
const state = connected ? JSON.parse(readFileSync(marker, 'utf8')) : {home, phase:'active', files:[]};
function save(phase, files = state.files, cleanup = undefined) {
  const tmp = `${marker}.${randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify({home, phase, files, cleanup}), {flag:'wx', mode:0o600});
    renameSync(tmp, marker);
    Object.assign(state, {phase, files, cleanup});
  } finally { rmSync(tmp, {force:true}); }
}
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
function inventory(dir) {
  return readdirSync(dir, {recursive:true, withFileTypes:true}).filter(entry => entry.isFile()).map(entry => {
    const source = join(entry.parentPath, entry.name);
    return {path:relative(dir, source), hash:digest(source)};
  });
}
function checkDestination(path, expected) {
  let target = root;
  for (const component of path.split(sep)) {
    target = join(target, component);
    const stat = lstatSync(target, {throwIfNoEntry:false});
    if (!stat) return;
    if (stat.isSymbolicLink()) throw Error(`Путь установки содержит ссылку: ${path}`);
    if (target === join(root, path) && (!stat.isFile() || stat.nlink !== 1 || !expected || digest(target) !== expected)) {
      throw Error(`Файл не принадлежит установщику или изменён: ${path}`);
    }
  }
}
if (upgrade && !connected) throw Error('Нет подключённой установки Tokenplan.');
if (state.home !== home) {
  throw Error('Tokenplan настроен для другого профиля Codex. Настройки не изменены.');
}
if (!['active', 'profile', 'plugin', 'market', 'files'].includes(state.phase) || !Array.isArray(state.files)) {
  throw Error('Повреждена запись установки Tokenplan.');
}
if (process.argv[2] !== 'uninstall' && state.phase !== 'active') throw Error('Сначала завершите удаление Tokenplan.');
if (!connected && process.argv[2] === 'uninstall') process.exit(0);
const name = 'codex-desktop-tokenplan';
const plugin = join(root, 'plugins', name);
const selector = `${name}@tokenplan`;
const cli = join(plugin, 'dist', 'cli.js');
const pluginVersion = dir => JSON.parse(readFileSync(join(dir, 'plugins', name, '.codex-plugin', 'plugin.json'), 'utf8')).version;
const version = process.argv[2] === 'uninstall' ? null : pluginVersion(stage);
function removeUpgradeFiles() {
  for (const {path, hash, inno} of state.files) {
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
if (state.phase === 'files') {
  removeUpgradeFiles();
  process.exit(0);
}
const opts = { windowsHide: true, encoding: 'utf8', timeout: 60000 };
const codex = execFileSync(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
  ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-AppxPackage OpenAI.Codex).InstallLocation'], opts).trim();
const bin = join(codex, 'app/resources/codex.exe');
if (!codex || !existsSync(bin)) throw Error('Установите Codex Desktop для текущего пользователя Windows.');
const run = (...args) => execFileSync(bin, ['plugin', ...args], opts);
const market = JSON.parse(run('marketplace', 'list', '--json')).marketplaces.find(m => m.name === 'tokenplan');
// Codex expands short Windows paths (e.g. the 8.3 alias used by TEMP).
if (market && realpathSync.native(market.root) !== realpathSync.native(root)) {
  throw Error('Уже подключён другой источник Tokenplan. Настройки не изменены.');
}
class CatalogUnavailable extends Error {}
function configure(action) {
  const child = spawnSync(join(root, 'runtime', 'node.exe'), [cli, action], {
    stdio: 'inherit', windowsHide: true, env: {...process.env, TOKENPLAN_REQUIRE_PROFILE: connected ? '1' : '0'},
  });
  if (action === 'install' && child.status === 21) throw new CatalogUnavailable('Нет доступных моделей Tokenplan.');
  if (child.status !== 0) throw Error(`Tokenplan: ${action} не завершён.`);
}
let added = false;
function disconnect() {
  const profile = join(home, 'tokenplan.config.toml');
  const backup = `${profile}.bak`;
  const key = join(home, 'tokenplan', 'credential.json');
  const hash = path => existsSync(path) ? digest(path) : null;
  if (state.phase === 'active') {
    const managed = digest(profile);
    const original = hash(backup);
    save('active'); // Prove the journal can be replaced before revoking the device.
    configure('uninstall');
    save('profile', state.files, {managed, original, credential:digest(key)});
  }
  if (state.phase === 'profile') {
    const {managed, original, credential} = state.cleanup;
    const current = hash(profile);
    const restored = current === original && !existsSync(backup);
    if (!restored && (current !== managed || hash(backup) !== original)) {
      throw Error('Профиль или резервная копия изменились во время удаления.');
    }
    if (existsSync(key)) {
      if (digest(key) !== credential) throw Error('Данные подключения изменились во время удаления.');
      unlinkSync(key);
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
    if (market) run('remove', selector);
    save('market');
  }
  if (state.phase === 'market') {
    if (market) run('marketplace', 'remove', 'tokenplan');
    save('files');
  }
  removeUpgradeFiles();
}
function register(expected) {
  const raw = run('add', selector, '--json');
  added = true;
  const result = JSON.parse(raw);
  if (result.pluginId !== selector || result.version !== expected) throw Error('Версия в Codex отличается от установщика.');
  for (const file of ['dist/cli.js', 'dist/hud/codex-hud.exe', 'shim/codex.exe']) {
    if (!readFileSync(join(plugin, file)).equals(readFileSync(join(result.installedPath, file)))) {
      throw Error(`Codex: не совпадает ${file}`);
    }
  }
}
if (upgrade) {
  if (!market) throw Error('Не найден подключённый источник Tokenplan.');
  const priorFiles = state.files;
  const owned = new Map(priorFiles.map(file => [file.path, file]));
  const incoming = inventory(stage);
  for (const {path} of incoming) {
    if (!owned.has(path) && !join(root, path).startsWith(plugin + sep)) throw Error(`Неизвестный компонент: ${path}`);
    checkDestination(path, owned.get(path)?.hash);
  }
  const previous = pluginVersion(root);
  const backup = mkdtempSync(join(root, '.rollback-'));
  const undo = [];
  let registering = false;
  try {
    for (const {path, hash} of incoming) {
      const source = join(stage, path);
      const destination = join(root, path);
      const old = owned.get(path);
      checkDestination(path, old?.hash);
      if (old?.hash === hash && existsSync(destination)) continue;
      owned.set(path, {path, hash, inno:old?.inno === true});
      mkdirSync(dirname(destination), {recursive: true});
      if (existsSync(destination)) {
        const saved = join(backup, String(undo.length));
        copyFileSync(destination, saved);
        undo.push(() => copyFileSync(saved, destination));
      } else {
        undo.push(() => rmSync(destination, {force:true}));
      }
      copyFileSync(source, destination);
    }
    save('active', [...owned.values()]);
    undo.push(() => save('active', priorFiles));
    registering = true;
    register(version);
    configure('install');
  } catch (error) {
    const failures = [];
    for (const restore of undo.reverse()) {
      try { restore(); } catch (failure) { failures.push(failure); }
    }
    if (registering) {
      try { register(previous); } catch (failure) { failures.push(failure); }
    }
    if (failures.length) throw new AggregateError([error, ...failures], `Откат не завершён. Копии: ${backup}`);
    rmSync(backup, {recursive:true});
    if (error instanceof CatalogUnavailable) process.exit(21);
    throw error;
  }
  try { rmSync(backup, {recursive:true}); }
  catch { console.warn(`Обновление завершено. Не удалось удалить резервную копию: ${backup}`); }
} else if (process.argv[2] === 'uninstall') {
  disconnect();
} else if (process.argv[2] === 'install') {
  if (!connected) {
    state.files = inventory(resolve(process.argv[3])).map(file => ({...file, inno:true}));
    for (const {path, hash} of state.files) {
      checkDestination(path, hash);
      if (!existsSync(join(root, path))) throw Error(`Не установлен файл: ${path}`);
    }
    writeFileSync(marker, JSON.stringify(state), {flag: 'wx', mode: 0o600});
  }
  let createdMarket = false;
  try {
    if (!market) {
      run('marketplace', 'add', root);
      createdMarket = true;
    }
    register(version);
    configure('install');
  } catch (error) {
    if (!connected) save(createdMarket ? (added ? 'plugin' : 'market') : 'files');
    if (createdMarket) {
      if (added) {
        run('remove', selector);
        if (!connected) save('market');
      }
      run('marketplace', 'remove', 'tokenplan');
    }
    if (!connected) unlinkSync(marker);
    if (error instanceof CatalogUnavailable) process.exit(21);
    throw error;
  }
} else throw Error('Expected install or uninstall');
