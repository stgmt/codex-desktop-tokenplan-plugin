//go:build windows

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"unsafe"
)

const codexFamily = "OpenAI.Codex_2p2nqsd0c76g0"

func startNativePanel(args []string) {
	if !nativeServerArgs(args) || !nativePanelEnabled() || !codexDesktopParent() {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	dirs, ok := panelFolders()
	if !ok {
		return
	}
	hud, home := installedPanel(dirs.local, exe)
	if hud == nil {
		return
	}
	// Keep the verified image open without write/delete sharing through CreateProcess.
	defer hud.Close()
	cmd := nativePanelCommand(hud.Name(), home, dirs)
	if cmd.Start() == nil {
		_ = cmd.Process.Release()
	}
}

func nativeServerArgs(args []string) bool {
	// Desktop places global configuration on both sides of the subcommand.
	// Consume values as opaque data. Never forward them to the panel.
	server := false
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "-c", "--config":
			i++
			if i >= len(args) || strings.IndexByte(args[i], '=') < 1 {
				return false
			}
		case "app-server":
			if server {
				return false
			}
			server = true
		case "--analytics-default-enabled", "--listen=stdio://":
			if !server {
				return false
			}
		case "--listen":
			i++
			if !server || i >= len(args) || args[i] != "stdio://" {
				return false
			}
		default:
			return false
		}
	}
	return server
}

func nativePanelEnabled() bool {
	for _, name := range []string{
		"TOKENPLAN_NO_HUD", "TOKENPLAN_NO_SHIM", "TOKENPLAN_SHIM_ACTIVE",
		"TOKENPLAN_REAL_CODEX_EXE", "TOKENPLAN_CATALOG_URL", "TOKENPLAN_SETUP_REPORT",
		"TOKENPLAN_CI_SETUP", "TOKENPLAN_VM_SETUP", "TOKENPLAN_VM_PICKER", "TOKENPLAN_VM_DELIVERY",
	} {
		if os.Getenv(name) != "" {
			return false
		}
	}
	return true
}

var kernel = syscall.NewLazyDLL("kernel32.dll")

// Check the actual parent handle, not a process name or a directory supplied
// by the caller. A reused PID cannot belong to a newer parent.
func codexDesktopParent() bool {
	const queryLimitedInformation = 0x1000
	parent, err := syscall.OpenProcess(queryLimitedInformation, false, uint32(os.Getppid()))
	if err != nil {
		return false
	}
	defer syscall.CloseHandle(parent)
	self, err := syscall.GetCurrentProcess()
	var born, parentBorn, exit, user, cpu syscall.Filetime
	var code uint32
	if err != nil || syscall.GetProcessTimes(parent, &parentBorn, &exit, &cpu, &user) != nil ||
		syscall.GetProcessTimes(self, &born, &exit, &cpu, &user) != nil ||
		parentBorn.Nanoseconds() > born.Nanoseconds() ||
		syscall.GetExitCodeProcess(parent, &code) != nil || code != 259 {
		return false
	}
	family := packageString(parent, "GetPackageFamilyName")
	if family != codexFamily {
		return false
	}
	full := packageString(parent, "GetPackageFullName")
	name, err := syscall.UTF16PtrFromString(full)
	pathProc := kernel.NewProc("GetPackagePathByFullName")
	imageProc := kernel.NewProc("QueryFullProcessImageNameW")
	if err != nil || full == "" || pathProc.Find() != nil || imageProc.Find() != nil {
		return false
	}
	var path, image [32768]uint16
	size := uint32(len(path))
	if rc, _, _ := pathProc.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&path[0]))); rc != 0 {
		return false
	}
	size = uint32(len(image))
	if ok, _, _ := imageProc.Call(uintptr(parent), 0, uintptr(unsafe.Pointer(&image[0])), uintptr(unsafe.Pointer(&size))); ok == 0 {
		return false
	}
	return desktopImage(syscall.UTF16ToString(path[:]), syscall.UTF16ToString(image[:]))
}

func desktopImage(root, image string) bool {
	return filepath.IsAbs(root) && (samePath(image, filepath.Join(root, "app", "ChatGPT.exe")) ||
		samePath(image, filepath.Join(root, "app", "Codex.exe")))
}

func packageString(process syscall.Handle, method string) string {
	proc := kernel.NewProc(method)
	if proc.Find() != nil {
		return ""
	}
	var buf [256]uint16
	n := uint32(len(buf))
	rc, _, _ := proc.Call(uintptr(process), uintptr(unsafe.Pointer(&n)), uintptr(unsafe.Pointer(&buf[0])))
	if rc != 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:])
}

type panelDirs struct {
	windows, local, roaming, profile string
}

// Use Windows' folders rather than trusting an inherited LOCALAPPDATA, PATH,
// TEMP or SystemRoot to select an executable or DLL search directory.
func panelFolders() (panelDirs, bool) {
	var dirs panelDirs
	var buf [syscall.MAX_PATH]uint16
	proc := kernel.NewProc("GetSystemWindowsDirectoryW")
	if proc.Find() != nil {
		return dirs, false
	}
	n, _, _ := proc.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 || n >= uintptr(len(buf)) {
		return dirs, false
	}
	dirs.windows = syscall.UTF16ToString(buf[:])
	folder := syscall.NewLazyDLL(filepath.Join(dirs.windows, "System32", "shell32.dll")).NewProc("SHGetFolderPathW")
	if folder.Find() != nil {
		return dirs, false
	}
	for id, dest := range map[uintptr]*string{0x1c: &dirs.local, 0x1a: &dirs.roaming, 0x28: &dirs.profile} {
		rc, _, _ := folder.Call(0, id, 0, 0, uintptr(unsafe.Pointer(&buf[0])))
		if rc != 0 {
			return dirs, false
		}
		*dest = syscall.UTF16ToString(buf[:])
	}
	return dirs, true
}

func nativePanelCommand(exe, home string, dirs panelDirs) *exec.Cmd {
	const createNoWindow = 0x08000000
	cmd := exec.Command(exe, "--daemon", "--native-panel")
	cmd.Dir = filepath.Dir(exe)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow, NoInheritHandles: true}
	system := filepath.Join(dirs.windows, "System32")
	temp := filepath.Join(dirs.local, "Temp")
	cmd.Env = []string{
		"CODEX_HOME=" + home, "USERPROFILE=" + dirs.profile,
		"LOCALAPPDATA=" + dirs.local, "APPDATA=" + dirs.roaming,
		"SystemRoot=" + dirs.windows, "WINDIR=" + dirs.windows,
		"SystemDrive=" + filepath.VolumeName(dirs.windows),
		"TEMP=" + temp, "TMP=" + temp,
		"PATH=" + strings.Join([]string{system, dirs.windows, filepath.Join(system, "WindowsPowerShell", "v1.0")}, ";"),
	}
	return cmd
}

var panelShimName = regexp.MustCompile(`(?i)^codex-[0-9]+\.[0-9]+\.[0-9]+\.exe$`)

// connected-profile.json belongs to the Windows installer. It records both
// the registered home and digests before the two copies are deployed there.
func installedPanel(local, exe string) (*os.File, string) {
	// Desktop may strip CODEX_CLI_PATH before exec. The running image and
	// the installer's hashes are authoritative even when it is absent.
	if configured := os.Getenv("CODEX_CLI_PATH"); configured != "" && !samePath(configured, exe) {
		return nil, ""
	}
	if !panelShimName.MatchString(filepath.Base(exe)) {
		return nil, ""
	}
	home := filepath.Dir(filepath.Dir(filepath.Dir(exe)))
	if !samePath(exe, filepath.Join(home, "tokenplan", "shim", filepath.Base(exe))) {
		return nil, ""
	}
	record := openPanelFile(filepath.Join(local, "Programs", "TokenplanCodex", "connected-profile.json"))
	if record == nil {
		return nil, ""
	}
	defer record.Close()
	var state struct {
		Home, Phase string
		Files       []struct{ Path, Hash string }
	}
	data, err := io.ReadAll(io.LimitReader(record, 1<<20))
	if err != nil || json.Unmarshal(data, &state) != nil || state.Phase != "active" || !samePath(state.Home, home) {
		return nil, ""
	}
	const base = "plugins\\codex-desktop-tokenplan\\"
	expected := map[string]string{}
	for _, entry := range state.Files {
		if _, duplicate := expected[entry.Path]; duplicate {
			return nil, ""
		}
		expected[entry.Path] = entry.Hash
	}
	shim := openPanelFile(exe)
	if shim == nil {
		return nil, ""
	}
	defer shim.Close()
	if !panelDigestMatches(shim, expected[base+"shim\\codex.exe"]) {
		return nil, ""
	}
	hud := openPanelFile(filepath.Join(home, "tokenplan", "hud", "codex-hud.exe"))
	if hud == nil {
		return nil, ""
	}
	if !panelDigestMatches(hud, expected[base+"dist\\hud\\codex-hud.exe"]) {
		hud.Close()
		return nil, ""
	}
	return hud, home
}

func panelDigestMatches(file *os.File, expected string) bool {
	h := sha256.New()
	_, err := io.Copy(h, file)
	return err == nil && hex.EncodeToString(h.Sum(nil)) == expected
}

func openPanelFile(path string) *os.File {
	if !filepath.IsAbs(path) || len(filepath.VolumeName(path)) != 2 || strings.Contains(path[2:], ":") {
		return nil
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || !samePath(path, resolved) {
		return nil
	}
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return nil
	}
	h, err := syscall.CreateFile(p, syscall.GENERIC_READ, syscall.FILE_SHARE_READ, nil, syscall.OPEN_EXISTING, syscall.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil
	}
	var info syscall.ByHandleFileInformation
	if syscall.GetFileInformationByHandle(h, &info) != nil || info.NumberOfLinks != 1 ||
		info.FileAttributes&(syscall.FILE_ATTRIBUTE_REPARSE_POINT|syscall.FILE_ATTRIBUTE_DIRECTORY) != 0 {
		syscall.CloseHandle(h)
		return nil
	}
	return os.NewFile(uintptr(h), path)
}
