//go:build windows

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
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

func TestNativePanelPackageImage(t *testing.T) {
	for _, method := range []string{"GetPackageFamilyName", "GetPackageFullName", "GetPackagePathByFullName", "QueryFullProcessImageNameW"} {
		if err := kernel.NewProc(method).Find(); err != nil {
			t.Fatal(method, err)
		}
	}
	if codexDesktopParent() {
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

func TestNativePanelRegisteredInstallOnly(t *testing.T) {
	base := t.TempDir()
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
	t.Setenv("CODEX_HOME", filepath.Join(base, "unrelated"))
	t.Setenv("CODEX_CLI_PATH", "")
	check(false)
	save(home, "connecting")
	check(false)
	save(base, "active")
	check(false)
	save(home, "active")
	check(true)
	t.Setenv("CODEX_CLI_PATH", shim)
	check(true)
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
	cmd := nativePanelCommand(exe, home, dirs)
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
	if os.Getenv("CODEX_HOME") != expected || os.Getenv("OPENAI_API_KEY") != "" || os.Getenv("TOKENPLAN_API_KEY") != "" {
		t.Fatal("invalid environment")
	}
	for _, stream := range []*os.File{os.Stdin, os.Stdout, os.Stderr} {
		if info, err := stream.Stat(); err == nil && info.Mode()&os.ModeNamedPipe != 0 {
			t.Fatal("inherited RPC pipe")
		}
	}
}
