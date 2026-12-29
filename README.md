# Tokenplan для Codex Desktop на Windows

Плагин добавляет модели [Tokenplan](https://tokenplan.aipomogator.ru/) в общий
список моделей Codex. После установки откройте **новый чат** и выберите в списке
модель с пометкой **Tokenplan ·**. Кнопка **Try now** в карточке плагина
добавляет упоминание Tokenplan в чат. Модель нужно выбрать отдельно.
Вход в ChatGPT и модель по умолчанию сохраняются.

## Установка на Windows x64

1. Установите Codex Desktop для своего пользователя Windows и один раз откройте его.
   Сохраните работу и полностью выйдите из Codex, в том числе из области уведомлений.
2. Скачайте установщик `Tokenplan-Codex-<версия>-x64.exe` из
   [последнего стабильного выпуска](https://github.com/stgmt/codex-desktop-tokenplan-plugin/releases/latest).
   Если стабильного выпуска нет, сборки с пометкой **Pre-release** предназначены только для проверки.
   Архив исходников и добавление плагина через маркетплейс не заменяют установщик.
3. Сверьте SHA-256 с опубликованным для этого файла. Например, в PowerShell в папке загрузки:

   ```powershell
   Get-FileHash .\Tokenplan-Codex-*-x64.exe -Algorithm SHA256
   ```

   Установщик не подписан сертификатом издателя. При несовпадении суммы или блокировке
   защитой Windows не запускайте файл и не отключайте защиту. Обратитесь в поддержку.
4. Запустите установщик от своего пользователя. Node.js и панель остатка входят в комплект.
   Подтвердите **только свой** запрос в браузере на `https://tokenplan.aipomogator.ru/device`.
   Не передавайте код входа и ключ другим людям, в том числе в поддержку.
5. Когда мастер подтвердит подключение, откройте **новый чат**, выберите модель
   с пометкой **Tokenplan ·** и отправьте короткий запрос. Чтобы сменить
   поставщика, начните ещё один чат.

Открывайте **Пуск → Codex с Tokenplan**. Панель появится в строке ввода,
как только Codex загрузится. Если вы уже работаете в обычном Codex без
локального подключения, можно продолжать текущий чат. Панель подключится
при следующем запуске через этот ярлык. Плагин использует локальный порт
на вашем компьютере. Не открывайте его для других устройств.

## Как проверить остаток

Перед выбором модели в Codex отображается остаток подписки. Например,
`week 60% · mo 80%` означает, что осталось 60% недельного лимита и 80%
месячного бюджета. Расход за последние семь дней сравнивается с недельным
лимитом сервера. Месячное значение относится к текущему периоду подписки.

Проценты округляются вниз. Положительный остаток меньше процента выглядит
как `<1%`. Исчерпанный лимит выделяется цветом. Команда `usage --json`
сохраняет точные данные сервера. Прочерки означают,
что данные недоступны. Проверьте подключение и вход в [личный кабинет](https://tokenplan.aipomogator.ru/dashboard).

### Вход и выход

Нажмите шестерёнку рядом с остатком подписки. Выберите **Выйти из Токенплана**
и подтвердите выход. Плагин останется в Codex. Подписка, вход в ChatGPT и вход
на сайте сохранятся. Выход касается только подключения Токенплана на этом устройстве.

В узкой строке надпись сокращается до **Активировать**. Если места мало, откройте меню шестерёнки.

После выхода нажмите **Активировать Токенплан** или выберите **Войти в Токенплан**
в меню шестерёнки. Проверьте аккаунт в браузере
и подтвердите устройство. Если нужен другой аккаунт, смените его на сайте до подтверждения.
Вернитесь в Codex и откройте новый чат. После входа без подписки кнопка
**Активировать Токенплан** открывает выбор тарифа.

Чтобы получить подробную сводку без запроса к модели, после установки в стандартную
папку выполните в PowerShell

```powershell
$app = Join-Path $env:LOCALAPPDATA 'Programs\TokenplanCodex'
& "$app\runtime\node.exe" "$app\plugins\codex-desktop-tokenplan\dist\cli.js" usage
```

Команда `/prompts:tokenplanusage` в чате просит модель выполнить ту же команду
в терминале. Такой запрос к модели может расходовать бюджет.

## Обновление и удаление

- **Переход с 1.6.0 и более ранних версий.** Один раз закройте Codex и установите
  новую версию поверх старой для того же пользователя Windows. Удалять плагин не нужно.
- **Автообновление.** При запуске через «Codex с Tokenplan» плагин в фоне проверяет
  последний стабильный выпуск и загружает его, если он новее. Для установки полностью
  закройте Codex, включая значок в области уведомлений. Плагин не закрывает чаты и
  не запускает Codex после установки. Следующий запуск — через тот же ярлык.
  Подключение устройства сохраняется. Если вы вышли, новый вход не начнётся сам.
- Проверка обновления использует подпись описания выпуска и SHA-256 установщика.
  Если сеть недоступна, подпись неверна или Codex снова открыт, установку пропускаем.
  Следующая проверка пройдёт при запуске. Для ручной установки закройте Codex
  и запустите скачанный файл. Если старый ключ отозван, мастер предложит новый вход.
- **Вход или обновление прервались.** Закройте Codex и повторно запустите тот же установщик.
  Если мастер сообщает о незавершённом восстановлении, не удаляйте папку приложения
  или резервные копии. Если ошибка повторяется, сообщите поддержке текст ошибки и время.
- **Код 21.** Tokenplan не вернул ни одной доступной модели. Подтверждение входа в браузере
  ещё не означает, что подключение готово. Повторите установку после восстановления доступа.
- **Удаление.** Закройте Codex, подключитесь к интернету и выберите **Параметры → Приложения →
  Установленные приложения → Tokenplan для Codex Desktop → Удалить**. Если отзыв устройства
  прервался из-за проблем со связью, восстановите доступ к интернету и повторите удаление.
  Если ключ уже не действует, проверьте список устройств в личном кабинете.
  Не стирайте файлы вручную.

Если в списке есть только модели ChatGPT, проверьте доступ к Tokenplan и откройте
список снова через минуту. Плагин добавляет модели, только когда получил каталог
Tokenplan и полный список Codex. Если Codex вернул лишь часть списка, плагин не
может исключить совпадение имён и оставляет выбор моделей без изменений.

## Сессия Codex

При генерации Codex сам выставляет User-Agent и `thread-id`. Плагин не закрепляет заголовки за профилем. Субагент имеет собственный `thread-id`, а `session-id` может совпадать с родительским. Шлюз передаёт в OpenCode Go значение `thread-id` под именем `x-opencode-session`. При возобновлении чата сохраняется прежний UUID.

Сервер Tokenplan сообщает название, описание, размеры контекста и ответа, типы входных данных и доступные уровни усилий для каждой модели. При открытии чата и отправке сообщений Desktop сверяет выбор с сервером. Если сохранённый уровень больше недоступен, применяется выбор по умолчанию этой модели. Явный неподдерживаемый запрос отклоняется до отправки. Для моделей без рассуждения переключатель не нужен. При смене подключения откройте список моделей заново. Внешние клиенты без обёртки должны сами учитывать эти значения.

Маршрут Tokenplan Responses не поддерживает встроенный поиск Codex. Команда `codex -p tokenplan` использует `web_search = "disabled"` только в файле `tokenplan.config.toml`. Глобальную настройку поиска установщик оставляет прежней.

В Desktop плагин запускает `app-server` через входящий в поставку shim. При создании чата (`thread/start`) shim отключает встроенный поиск для явно выбранного провайдера Tokenplan и для моделей, которые плагин добавил в список Codex. При совпадении идентификаторов в списке остаётся родная модель Codex.

После перезапуска можно продолжить открытый чат Tokenplan до загрузки списка моделей. Для продолжения (`thread/resume`) и ответвления (`thread/fork`) по идентификатору shim запрашивает у Codex метаданные чата через `thread/read` без сообщений. Так он восстанавливает настройку поиска и при передаче сохранённой модели в `model` или `config.model`. Если передан путь к истории чата Tokenplan, он должен совпадать с путём из метаданных. При расхождении shim останавливает запрос. Явный выбор OpenAI или другого провайдера сохраняется. Поиск в чатах этих провайдеров остаётся без изменений.

Для своего клиента app-server указывайте `modelProvider: "tokenplan"` при создании, продолжении и ответвлении. Запускайте app-server через shim. Если вы запускаете исходный бинарник напрямую, передавайте `config: {web_search: "disabled"}` для этих потоков самостоятельно. Без этой настройки шлюз отклоняет неподдерживаемый инструмент с HTTP 400 `unsupported_web_search`. Никогда не записывайте постоянные `thread-id` и User-Agent в таблицу провайдера.

## Удаление после отзыва на другом устройстве

Обычное удаление вызывает DELETE устройства. При ответе Tokenplan 401 плагин проверяет тем же ключом GET `/api/client/usage` на том же сервере. Только два согласованных ответа об отказе ключу позволяют завершить локальную очистку. В этом случае плагин сообщает, что не может подтвердить новый отзыв на сервере. Пустой ответ, HTML, другой формат ошибки, действующий ключ, таймаут, перенаправление, 403 или 5xx сохраняют возможность повторить удаление. Откат неудачной установки по-прежнему требует успешного отзыва. Ключи, введённые вручную, не отзываются.

## Проверки для разработчиков

Для локальной проверки укажите путь к настоящему исполняемому файлу Codex в `TOKENPLAN_REAL_CODEX_EXE`. После `npm ci` выполните `npm run test:sessions` с Go 1.26.4 и Node 22.18 или новее. На Windows тест использует поставляемый shim, на Linux собирает его. В изолированном профиле проверяются объединённый список моделей, авторизация плагина, дочерний поток, перезапуск, ответвление, новый чат и отсутствие встроенного поиска. Локальный HTTP-сервер имитирует ответы: действующий ключ не нужен. Это не проверка пользовательского интерфейса и не запрос к платному поставщику.

Отдельный ручной сценарий `scripts/e2e-stand.mjs` вызывает платного поставщика через API локального одноразового стенда. Он проверяет учёт одного HTTP-запроса. Для сквозной приёмки нужны независимые пользователи и процессы Codex.

Вне CI укажите адрес стенда на loopback в `TOKENPLAN_STAND_URL`, сессию его владельца в `TOKENPLAN_OWNER_SESSION`, назначенный внешний прокси в `TOKENPLAN_PROXY_URL`, идентификатор квоты в `TOKENPLAN_GO_SCOPE`, подтверждённую цену в `TOKENPLAN_GO_PRICE_USD` и ключ в `OPENCODE_GO_API_KEY`. Передавайте секреты через защищённое окружение. Скрипт проверяет результат импорта и пробу прокси до чтения ключа. После привязки через `proxy_ids` он перечитывает объект, назначение и окна. При ошибке остановите запуск, не переключайте маршрут. Удалите одноразовый стенд после проверки.

## How it works

Tokenplan provider for Codex Desktop: subscription login, catalog, separate usage.

This package connects Codex Desktop/CLI to the Tokenplan gateway: it signs
you in with the gateway device flow (or a pasted key), stores the issued key
in one credential file, adds a `tokenplan` provider (`wire_api = "responses"`,
key delivered by the plugin's `auth` command, catalog served by the gateway
itself) and a `tokenplan` Codex profile, and exposes Tokenplan usage as an
installer/CLI `usage` command (no MCP).

Installing also writes `~/.codex/prompts/tokenplanusage.md`. Codex Desktop
shows it in the slash menu as `/prompts:tokenplanusage`; selecting it asks the
model to run the bundled `usage` CLI command and print the result. Codex does
not allow a plugin to register an arbitrary `/tokenplanusage` slash command.
On Windows the bundled HUD (`dist/hud/codex-hud.exe`, built from the
`hud/` submodule fork) is required. Setup copies it to `~/.codex/tokenplan/hud/`
and checks that its daemon starts. The Russian usage pill uses a local CDP
connection to Codex Desktop. A running process does not prove visibility. Set
`TOKENPLAN_NO_HUD=1` to copy without starting. Re-running install updates
the bundled HUD exe (a running daemon is stopped before the copy). Startup
runs in the background. The plugin waits for the local Desktop connection
and leaves an existing chat open. If that session has no debug port, the
panel can attach on the next launch through the Tokenplan shortcut.
Uninstall stops the panel (`--stop`) before removing Tokenplan files.

Your native ChatGPT login stays the default. A small local shim (pointed to
by the user environment variable `CODEX_CLI_PATH`) merges Tokenplan models
into the Desktop model picker next to the native ones and routes a new chat
to the provider of the model you picked; subscription traffic itself stays
inside the genuine Codex binary.

## Manual setup for development (not the Windows installer)

1. Add the marketplace and the plugin in Codex Desktop:

   - marketplace: this repository (`stgmt/codex-desktop-tokenplan-plugin`)
   - plugin: `codex-desktop-tokenplan`

2. One-time setup from a clone of this repository (no npm publish is used —
   `npx` is not involved):

   ```sh
   node dist/cli.js install
   ```

   On first use `install` (alias `setup`) runs the device login: it prints
   `verification_url` and opens your browser (unless `TOKENPLAN_NO_BROWSER=1`)
   so you can approve the device. Use `--paste` instead to paste an existing
   Tokenplan API key on stdin. The key is validated against `GET /v1/models`
   before it is stored. If configuration fails, the CLI attempts to revoke
   the just-issued device and reports a failed revocation. A repeated install
   reuses the saved key. Pasted keys are not revoked by uninstall.

3. Restart Codex Desktop. Tokenplan models now sit in the same model
   picker as native ChatGPT models: pick one in a new chat and the chat
   runs on Tokenplan; native chats are untouched. A thread keeps the
   provider it started with — switching providers applies to new chats.

On Windows, setup also copies the merged-picker shim (`shim/codex.exe`
from this bundle) to `~/.codex/tokenplan/shim/` and sets the user
environment variable `CODEX_CLI_PATH` to the versioned executable. If
`CODEX_CLI_PATH` already points somewhere else, setup stops without replacing
it. `--no-shim` skips this step. The standalone CLI profile remains usable.
Uninstall removes the variable when it still points at our shim.

After restarting Desktop, you can resume a Tokenplan chat before the model
picker loads. For `thread/resume` and `thread/fork` by ID, the shim checks
the saved provider via `thread/read` without fetching messages. It disables
built-in web search for the saved Tokenplan model even when Desktop supplies
`model` or `config.model`. If a supplied rollout path conflicts with the
stored Tokenplan chat, the shim stops the request. An explicit choice of
OpenAI or another provider keeps that provider's search settings.
Clients bypassing the shim must set `config.web_search` to `"disabled"`
for Tokenplan threads.

Start Codex CLI with the profile: `codex -p tokenplan`.

## Commands

All commands run from the bundled `dist/cli.js` (`node dist/cli.js <command>`,
or the `tokenplan-codex` bin):

| Command | What it does |
| --- | --- |
| `install` / `setup` | Device login (or `--paste`), validate key, store credential, write catalog + `tokenplan` profile + provider table (native default untouched), install merged-picker shim on Windows (`--no-shim` opts out) |
| `refresh` | Rewrite `~/.codex/tokenplan/models.json` from `GET /v1/models` (an empty/failed fetch never overwrites a good catalog) and check for a newer stable Windows installer on GitHub (stderr notice only) |
| `uninstall` | Restore the pre-install `tokenplan.config.toml` from `.bak` when one exists (otherwise remove the profile), roll back unchanged Tokenplan settings in Desktop's `config.toml` without restoring the whole file, remove the shim and its `CODEX_CLI_PATH`, remove our usage prompt, and remove credentials and catalog |
| `usage [--json]` | Show the last 7 days and current billing month as percentages of the monthly budget. Use `--json` for full precision. |
| `doctor` | PASS/WARN/FAIL checks: credential file, key validation, profile |
| `auth` | Print the stored api_key to stdout — this is the Codex provider auth command; the key is printed nowhere else |

Desktop uninstall preserves other TOML settings and any newer provider or
catalog selection. TOML comments and formatting are not round-tripped when the
file is rewritten. If an edited provider still depends on Tokenplan auth,
uninstall stops without deleting the config, backup or credential.

## Configuration

- `TOKENPLAN_API_URL` — gateway API base (default `https://tokenplan.aipomogator.ru`)
- `TOKENPLAN_BASE_URL` — gateway base for `/models` and inference (default `<apiBase>/v1`)
- `TOKENPLAN_NO_BROWSER=1` — do not open the browser during device login
- `CODEX_HOME` — Codex home directory (default `~/.codex`)

Files written under `$CODEX_HOME`:

- `tokenplan/credential.json` — `{version, api_key, token_id, device_label, gateway_base}`,
  owner-only (`0600`, directory `0700`) where the OS supports it
- `tokenplan/models.json` — diagnostic model snapshot from `GET /v1/models`
  (kept fresh by `refresh`; the configured catalog itself is served by the
  gateway at `<base_url>/codex/models`)
- `tokenplan/shim/codex-<version>.exe` — merged-picker shim copy (Windows), pointed to
  by the user `CODEX_CLI_PATH` variable
- `tokenplan.config.toml` — the `tokenplan` profile (previous file backed up to `.bak`)
- `tokenplan.config.toml.bak` — backup of the previous profile, if any

## Repository layout

- `src/` — installer sources (`cli.ts` entry, gateway client, profile
  writer, catalog mapper, credential store, usage prompt)
- `shim/` — merged-picker shim sources (`main.go`) and the built Windows
  binary (`codex.exe`, copied into the plugin package by the build;
  rebuild with `go build` inside `shim/`)
- `dist/cli.js` — committed bundled CLI (also copied by the build into
  `plugins/codex-desktop-tokenplan/dist/cli.js`)
- `plugins/codex-desktop-tokenplan/` — the Codex plugin package
  (`.codex-plugin/plugin.json`, bundled `dist/`)
- `hud/` — git submodule: `stgmt/codex-usage-hud` branch `tokenplan-pill`
  (fork of `fengbuming/codex-usage-hud` v1.7.1, MIT): trimmed pill-only
  Russian Tokenplan usage HUD (renderer injection via CDP). See
  `hud/TOKENPLAN-FORK.md` for the strip list, pill requirements and upstream
  maintenance process.
- `scripts/tokenplan.iss` and `scripts/windows-setup.mjs` — Windows installer,
  registration, update recovery and removal
- `.agents/plugins/marketplace.json` — the Tokenplan marketplace entry
- `test/` — `node --test` suites (profile writer, catalog mapper,
  credential modes, end-to-end install against a fake gateway)

The implementation is adapted from `vultr/model-provider-codex` (MIT);
see `NOTICE` and `LICENSE`.

## Development

Windows release build (PowerShell; Node 24.17.0 x64, Go 1.26.4, Python 3.14.6,
Inno Setup 6). Use the official Node.js LICENSE matching that binary.

```powershell
git submodule update --init hud
npm ci
$env:CGO_ENABLED = '0'
go -C shim test ./...
go -C shim build -trimpath -buildvcs=false -o codex.exe .
python -m pip install pyinstaller==6.22.3 pytest==9.1.1 playwright==1.61.0 zstandard==0.26.0
python -m playwright install chromium
python hud/tools/update_renderer_contract.py --check
$env:PYTHONPATH = 'hud/src'
python -m pytest hud/tests/test_tokenplan_usage.py hud/tests/test_tokenplan_delivery.py hud/tests/test_tokenplan_pill.py hud/tests/test_instance_lock.py
python hud/tools/build_exe.py
npm run build
npm run typecheck
npm test
./scripts/build-windows.ps1 -NodeLicense $env:NODE_LICENSE -OutputDir $env:OUTPUT_DIR
```

`npm run build -- --cli-only` rebuilds JavaScript only. It is not a Windows
delivery check. Windows CI uses a real Codex CLI, a local test server and an
isolated `CODEX_HOME` to register the published RC package, roll back a failed
update, update in place and uninstall. It also checks that the installer refuses
to proceed without Codex Desktop. A separate CI-only installer exercises the
Windows registry, Start menu and uninstaller using a known CLI directory in
place of Desktop discovery. Neither test proves that the Windows wizard,
sign-in or usage panel works in Desktop. Run the separate Windows 11 tests
with the unmodified installer and verify the subscription and visible panel.

## Publishing a stable Windows update

Keep the installer and its signature in the same GitHub release. On the Windows
release account, run the following command in PowerShell 7 with the SHA-256 of
the reviewed installer.

```powershell
./scripts/sign-windows-update.ps1 -OutputDir $env:OUTPUT_DIR -ExpectedSha256 $env:VERIFIED_SHA256
```

Upload both the unchanged installer and `tokenplan-windows.json` before making
the release the latest stable version. Check the published asset digests.
The signature covers the Windows x64 product, version, byte count and SHA-256.
The verification key is pinned in `src/update.ts`. The P-256 private key is
protected by Windows DPAPI for the release account and stays outside the
repository and CI. A key rotation needs a release trusted by the previous key
or a manual installer update.

The update worker writes its state to `%LOCALAPPDATA%\TokenplanCodex\updates\status.json`.
Once the installer exits, `last-install.json` in the same folder records the
versions and exit code. Check the installed version as well as that code.
To skip automatic checks for a session, set `TOKENPLAN_NO_UPDATE_CHECK=1`
in the environment before launching the plugin.
