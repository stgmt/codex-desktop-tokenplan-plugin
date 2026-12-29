//go:build windows

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

func TestNativePanelOnlyForLocalAppServer(t *testing.T) {
	for _, args := range [][]string{
		{"app-server", "--analytics-default-enabled"},
		{"app-server", "--listen", "stdio://"},
		{"-c", "features.code_mode_host=true", "app-server", "--analytics-default-enabled",
			"-c", "features.statsig_gates=true", "-c", "plugins.tool.enabled=true"},
		{"--config", "name=app-server", "app-server", "--config", "model=test"},
	} {
		if !nativeServerArgs(args) {
			t.Fatalf("rejected %v", args)
		}
	}
	for _, args := range [][]string{
		nil, {"--version"}, {"exec", "app-server"}, {"app-server", "generate-json-schema"},
		{"-c", "k=app-server"}, {"-c", "app-server"}, {"-c", "x=y", "exec", "app-server"},
		{"app-server", "-c"}, {"app-server", "app-server"}, {"--listen", "stdio://", "app-server"},
		{"app-server", "-c", "k=v", "--listen", "ws://localhost:9000"},
		{"app-server", "--listen"}, {"app-server", "--listen", "ws://localhost:9000"},
		{"--enable", "--concurrent-requests", "--remote", "--environment-id", "test"},
		{"app-server", "--analytics-default-enabled", "--remote", "--environment-id", "test"},
	} {
		if nativeServerArgs(args) {
			t.Fatalf("accepted %v", args)
		}
	}
	for _, key := range []string{"TOKENPLAN_NO_HUD", "TOKENPLAN_REAL_CODEX_EXE", "TOKENPLAN_SHIM_ACTIVE",
		"TOKENPLAN_CATALOG_URL", "TOKENPLAN_SETUP_REPORT", "TOKENPLAN_VM_PICKER"} {
		t.Run(key, func(t *testing.T) {
			t.Setenv(key, "1")
			if nativePanelEnabled() {
				t.Fatal("HUD should not be started")
			}
		})
	}
}

func TestFirstOpenUsesRealPackagedCLIWithoutPathOrBootstrap(t *testing.T) {
	expected := os.Getenv("TOKENPLAN_TEST_STORE_CLI")
	if expected == "" {
		t.Skip("requires installed OpenAI.Codex")
	}
	t.Setenv("LOCALAPPDATA", t.TempDir())
	t.Setenv("PATH", "")
	t.Setenv("TOKENPLAN_REAL_CODEX_EXE", "")
	path, err := resolveRealCodex()
	if err != nil || !samePath(path, expected) {
		t.Fatalf("no first-run CLI in the registered Desktop package: %v", err)
	}
	out, err := exec.Command(path, "--version").Output()
	if err != nil || !strings.Contains(string(out), "codex-cli") {
		t.Fatal("packaged CLI did not answer --version")
	}
}

func TestFirstOpenSelectsAnUnambiguousResource(t *testing.T) {
	dir := t.TempDir()
	path := func(name string) string { return filepath.Join(dir, name, "app", "resources", "codex.exe") }
	for _, name := range []string{"main", "other"} {
		if err := os.MkdirAll(filepath.Dir(path(name)), 0700); err != nil {
			t.Fatal(err)
		}
		// РИСК: это пустые файлы для проверки выбора, реальную версию
		// исполняем отдельно на установленном пакете Windows.
		if err := os.WriteFile(path(name), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	root := filepath.Join(dir, "main")
	missing := filepath.Join(dir, "resource-package")
	if got := installedResourceCLI([]string{"", missing, root}); got != path("main") {
		t.Fatal("registered CLI missing")
	}
	if installedResourceCLI([]string{root, filepath.Join(dir, "other")}) != "" ||
		installedResourceCLI([]string{missing, "relative"}) != "" {
		t.Fatal("ambiguous or relative package accepted")
	}
}

func TestNativePanelPackageImage(t *testing.T) {
	for _, method := range []string{"GetPackageFamilyName", "GetPackageFullName", "GetPackagePathByFullName", "QueryFullProcessImageNameW"} {
		if err := kernel.NewProc(method).Find(); err != nil {
			t.Fatal(method, err)
		}
	}
	if _, ok := codexDesktopParent(); ok {
		t.Fatal("go test parent accepted as Codex Desktop")
	}
	root := filepath.Join(t.TempDir(), "OpenAI.Codex_26.1.0.0_x64__2p2nqsd0c76g0")
	if !desktopImage(root, filepath.Join(root, "app", "ChatGPT.exe")) {
		t.Fatal("missing packaged application")
	}
	for _, exe := range []string{
		filepath.Join(root, "app", "resources", "ChatGPT.exe"),
		filepath.Join(root+"-other", "app", "ChatGPT.exe"),
		filepath.Join(root, "app", "other.exe"),
	} {
		if desktopImage(root, exe) {
			t.Fatal("accepted lookalike application")
		}
	}
}

func TestNativePanelDesktopRoot(t *testing.T) {
	const image = "ChatGPT.exe"
	const born = 134429797507013814
	// РИСК: фиксируем цепочку процессов для проверки гонок повторного PID.
	// Реальную регистрацию AppX отдельно проверяет TestNativePanelLiveAppX.
	processes := map[uint32]desktopProcess{
		10: {born, "package", image},
		11: {born + 1, "package", image},
		12: {born + 2, "package", image},
		20: {born - 1, "package", image},
	}
	entries := map[uint32]desktopEntry{
		1: {0, "explorer.exe"}, 10: {1, image}, 11: {10, image}, 12: {11, image}, 20: {1, image},
	}
	read := func(pid uint32) (desktopProcess, bool) { proc, ok := processes[pid]; return proc, ok }
	check := func(pid uint32, want bool) {
		t.Helper()
		owner, ok := desktopRoot(pid, born+3, entries, read)
		if ok != want || ok && owner.String() != "10:134429797507013814" {
			t.Fatalf("pid %d: owner=%v ok=%v want=%v", pid, owner, ok, want)
		}
	}
	check(12, true)
	check(10, true)
	check(99, false)
	check(1, false)
	delete(entries, 1)
	check(12, true)
	for _, invalid := range []desktopProcess{
		{born + 4, "package", image},
		{born, "other-package", image},
		{born, "package", filepath.Join("other", image)},
	} {
		processes[10] = invalid
		check(12, false)
	}
	delete(processes, 10)
	check(12, false)
	entries[11] = desktopEntry{11, image}
	check(12, false)
}

func TestNativePanelLiveAppX(t *testing.T) {
	raw := os.Getenv("TOKENPLAN_TEST_APPX_SHIM")
	if raw == "" {
		t.Skip("requires a running packaged Desktop and an independently measured owner")
	}
	pid, err := strconv.ParseUint(raw, 10, 32)
	if err != nil {
		t.Fatal(err)
	}
	child, err := syscall.OpenProcess(queryLimitedInformation, false, uint32(pid))
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.CloseHandle(child)
	owner, ok := desktopOwnerFor(child, uint32(pid))
	if !ok || owner.String() != os.Getenv("TOKENPLAN_TEST_APPX_OWNER") {
		t.Fatalf("shim %d owner=%v ok=%v", pid, owner, ok)
	}
	t.Logf("shim %d owner=%s", pid, owner)
}

func panelShortPath(t *testing.T, path string) string {
	t.Helper()
	raw, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	var buf [32768]uint16
	n, err := syscall.GetShortPathName(raw, &buf[0], uint32(len(buf)))
	if err != nil || n >= uint32(len(buf)) {
		t.Fatalf("GetShortPathName: %v", err)
	}
	return syscall.UTF16ToString(buf[:n])
}

func TestNativePanelShortPath(t *testing.T) {
	// Windows can disable 8.3 generation on new temporary directories while
	// retaining short names on existing directories.
	dir, err := filepath.EvalSymlinks(os.Getenv("ProgramFiles"))
	if err != nil {
		t.Fatal(err)
	}
	short := panelShortPath(t, dir)
	if got := panelPath(short); !samePath(got, dir) {
		t.Fatalf("short path %q expanded to %q, want %q", short, got, dir)
	}
	for _, invalid := range []string{"relative", `\\server\share\home`, `C:\folder\file:stream`} {
		if panelPath(invalid) != "" {
			t.Fatal("accepted remote or noncanonical path")
		}
	}
}

func TestNativePanelRegisteredInstallOnly(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	local := filepath.Join(base, "AppData", "Local")
	home := filepath.Join(base, "custom profile")
	shim := filepath.Join(home, "tokenplan", "shim", "codex-1.8.0.exe")
	hud := filepath.Join(home, "tokenplan", "hud", "codex-hud.exe")
	record := filepath.Join(local, "Programs", "TokenplanCodex", "connected-profile.json")
	write := func(path, body string) string {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256([]byte(body))
		return hex.EncodeToString(sum[:])
	}
	// РИСК: журнал повторяет inventory() установщика. Здесь не запускается
	// установка и вместо настоящих образов проверяются контролируемые байты.
	shimHash := write(shim, "installed shim")
	hudHash := write(hud, "installed HUD")
	save := func(registeredHome, phase string) {
		t.Helper()
		data, err := json.Marshal(map[string]any{"phase": phase, "home": registeredHome, "files": []map[string]any{
			{"path": "plugins\\codex-desktop-tokenplan\\shim\\codex.exe", "hash": shimHash, "inno": true},
			{"path": "plugins\\codex-desktop-tokenplan\\dist\\hud\\codex-hud.exe", "hash": hudHash, "inno": true},
		}})
		if err != nil {
			t.Fatal(err)
		}
		write(record, string(data))
	}
	check := func(want bool) {
		t.Helper()
		file, gotHome := installedPanel(local, shim)
		if file != nil {
			defer file.Close()
			if file.Name() != hud || gotHome != home {
				t.Fatal("wrong executable or profile")
			}
			if err := os.WriteFile(hud, []byte("swap"), 0600); err == nil {
				t.Fatal("verified image can be changed before start")
			}
		}
		if (file != nil) != want {
			t.Fatalf("panel allowed=%t want=%t", file != nil, want)
		}
	}
	t.Setenv("CODEX_HOME", "")
	t.Setenv("CODEX_CLI_PATH", "")
	check(false)
	save(home, "connecting")
	check(false)
	save(base, "active")
	check(false)
	save(home, "active")
	t.Setenv("CODEX_HOME", filepath.Join(base, "unrelated"))
	check(false)
	t.Setenv("CODEX_HOME", "")
	check(true)
	t.Setenv("CODEX_HOME", home)
	check(true)
	t.Setenv("CODEX_CLI_PATH", shim)
	check(true)
	if short := panelShortPath(t, home); !samePath(home, short) {
		t.Log("checking a real 8.3 profile path")
		t.Setenv("CODEX_HOME", short)
		t.Setenv("CODEX_CLI_PATH", filepath.Join(short, "tokenplan", "shim", filepath.Base(shim)))
		check(true)
		longShim := shim
		shim = os.Getenv("CODEX_CLI_PATH")
		save(short, "active")
		check(true)
		shim = longShim
		save(home, "active")
		t.Setenv("CODEX_HOME", home)
	}
	t.Setenv("CODEX_CLI_PATH", filepath.Join(base, "other.exe"))
	check(false)
	t.Setenv("CODEX_CLI_PATH", "")
	write(hud, "changed HUD")
	check(false)
	write(hud, "installed HUD")
	write(shim, "changed shim")
	check(false)
	write(shim, "installed shim")
	if err := os.Link(hud, filepath.Join(base, "alias.exe")); err != nil {
		t.Fatal(err)
	}
	check(false)
}

func TestNativePanelHonorsUserSwitches(t *testing.T) {
	t.Setenv("TOKENPLAN_NO_HUD", "0")
	t.Setenv("TOKENPLAN_NO_SHIM", "0")
	if !nativePanelEnabled() {
		t.Fatal("zero must leave the panel enabled")
	}
	for _, k := range []string{"TOKENPLAN_NO_HUD", "TOKENPLAN_NO_SHIM"} {
		t.Setenv(k, "1")
		if nativePanelEnabled() {
			t.Fatal("explicit opt-out ignored")
		}
		t.Setenv(k, "0")
	}
	for _, value := range []string{"", "1", "0", "inherited", "1 extra"} {
		t.Setenv("TOKENPLAN_NO_UPDATE_CHECK", value)
		env := nativePanelCommand("panel.exe", "home", panelDirs{}, desktopOwner{10, 134429797507013814}).Env
		count := 0
		for _, v := range env {
			if strings.HasPrefix(v, "TOKENPLAN_NO_UPDATE_CHECK=") {
				if v != "TOKENPLAN_NO_UPDATE_CHECK=1" {
					t.Fatal("copied untrusted environment value")
				}
				count++
			}
		}
		if (count == 1) != (value == "1") {
			t.Fatal("wrong opt-out status")
		}
	}
}

func TestNativePanelProcessIsIsolated(t *testing.T) {
	dirs, ok := panelFolders()
	if !ok || dirs.local == "" || dirs.profile == "" || dirs.windows == "" || dirs.roaming == "" {
		t.Fatal("system folder lookup failed")
	}
	home := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"TOKENPLAN_API_KEY", "OPENAI_API_KEY", "TOKENPLAN_HUD_LAUNCH", "NODE_OPTIONS", "PYTHONPATH", "CODEX_CLI_PATH", "PATH", "TEMP", "CODEX_HOME"} {
		t.Setenv(name, "must-never-leak")
	}
	t.Setenv("TOKENPLAN_DESKTOP_OWNER", "must-never-leak")
	cmd := nativePanelCommand(exe, home, dirs, desktopOwner{10, 134429797507013814})
	if !reflect.DeepEqual(cmd.Args, []string{exe, "--daemon", "--native-panel"}) || cmd.Dir != filepath.Dir(exe) ||
		cmd.Stdin != nil || cmd.Stdout != nil || cmd.Stderr != nil || !cmd.SysProcAttr.HideWindow ||
		!cmd.SysProcAttr.NoInheritHandles || cmd.SysProcAttr.CreationFlags&0x08000000 == 0 {
		t.Fatal("unsafe HUD launch")
	}
	if strings.Contains(strings.Join(cmd.Env, "\n"), "must-never-leak") {
		t.Fatal("unsafe inherited environment")
	}
	// РИСК: вместо HUD выполняем локальный дочерний тест тем же механизмом
	// CreateProcess. Имя аргумента проверено отдельно выше.
	cmd.Args = []string{exe, "-test.run=^TestNativePanelChild$"}
	cmd.Env = append(cmd.Env, "TEST_EXPECTED_HOME="+home)
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
}

func TestNativePanelChild(t *testing.T) {
	expected := os.Getenv("TEST_EXPECTED_HOME")
	if expected == "" {
		return
	}
	if os.Getenv("TOKENPLAN_DESKTOP_OWNER") != "10:134429797507013814" || os.Getenv("CODEX_HOME") != expected || os.Getenv("OPENAI_API_KEY") != "" || os.Getenv("TOKENPLAN_API_KEY") != "" {
		t.Fatal("invalid environment")
	}
	for _, stream := range []*os.File{os.Stdin, os.Stdout, os.Stderr} {
		if info, err := stream.Stat(); err == nil && info.Mode()&os.ModeNamedPipe != 0 {
			t.Fatal("inherited RPC pipe")
		}
	}
}
