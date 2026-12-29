//go:build windows

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"unsafe"
)

const codexFamily = "OpenAI.Codex_2p2nqsd0c76g0"
const queryLimitedInformation = 0x1000

func startNativePanel(args []string) {
	if !nativeServerArgs(args) || !nativePanelEnabled() {
		return
	}
	owner, ok := codexDesktopParent()
	if !ok {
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
	cmd := nativePanelCommand(hud.Name(), home, dirs, owner)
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
	if os.Getenv("TOKENPLAN_NO_HUD") == "1" || os.Getenv("TOKENPLAN_NO_SHIM") == "1" {
		return false
	}
	for _, name := range []string{
		"TOKENPLAN_SHIM_ACTIVE",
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

type desktopOwner struct {
	pid     uint32
	created uint64
}

func (o desktopOwner) String() string {
	return fmt.Sprintf("%d:%d", o.pid, o.created)
}

type desktopEntry struct {
	parent uint32
	name   string
}

func desktopSnapshot() (map[uint32]desktopEntry, bool) {
	snapshot, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, false
	}
	defer syscall.CloseHandle(snapshot)
	entries := make(map[uint32]desktopEntry)
	var p syscall.ProcessEntry32
	p.Size = uint32(unsafe.Sizeof(p))
	for err = syscall.Process32First(snapshot, &p); err == nil; err = syscall.Process32Next(snapshot, &p) {
		entries[p.ProcessID] = desktopEntry{p.ParentProcessID, syscall.UTF16ToString(p.ExeFile[:])}
	}
	return entries, err == syscall.ERROR_NO_MORE_FILES
}

func codexDesktopParent() (desktopOwner, bool) {
	self, err := syscall.GetCurrentProcess()
	if err != nil {
		return desktopOwner{}, false
	}
	return desktopOwnerFor(self, uint32(os.Getpid()))
}

func desktopOwnerFor(child syscall.Handle, pid uint32) (desktopOwner, bool) {
	created, ok := processCreation(child)
	if !ok {
		return desktopOwner{}, false
	}
	entries, ok := desktopSnapshot()
	if !ok {
		return desktopOwner{}, false
	}
	return desktopRoot(entries[pid].parent, created, entries, readDesktopProcess)
}

func processCreation(process syscall.Handle) (uint64, bool) {
	var born, exit, user, cpu syscall.Filetime
	var code uint32
	if syscall.GetProcessTimes(process, &born, &exit, &cpu, &user) != nil ||
		syscall.GetExitCodeProcess(process, &code) != nil || code != 259 {
		return 0, false
	}
	// The panel compares the raw FILETIME, in 100 ns units since 1601.
	ticks := uint64(born.HighDateTime)<<32 | uint64(born.LowDateTime)
	return ticks, ticks != 0
}

type desktopProcess struct {
	created     uint64
	full, image string
}

// Toolhelp supplies edges, never authority. Verify the app-server's immediate
// parent and every same-image ancestor on its live handle. Each birth time
// must precede its child's, otherwise the snapshot could refer to a reused PID.
func desktopRoot(pid uint32, childCreated uint64, entries map[uint32]desktopEntry, read func(uint32) (desktopProcess, bool)) (desktopOwner, bool) {
	var first desktopProcess
	seen := make(map[uint32]bool)
	for pid != 0 && !seen[pid] {
		seen[pid] = true
		entry, found := entries[pid]
		if !found {
			break
		}
		proc, ok := read(pid)
		if !ok || proc.created > childCreated || !strings.EqualFold(entry.name, filepath.Base(proc.image)) {
			break
		}
		if first.full == "" {
			first = proc
		} else if first.full != proc.full || !samePath(first.image, proc.image) {
			break
		}
		// The external launcher can have exited before the app-server starts.
		// A live same-name ancestor must pass the full identity checks above.
		next, alive := entries[entry.parent]
		if !alive || !strings.EqualFold(next.name, entry.name) {
			return desktopOwner{pid, proc.created}, true
		}
		pid, childCreated = entry.parent, proc.created
	}
	return desktopOwner{}, false
}

func readDesktopProcess(pid uint32) (desktopProcess, bool) {
	parent, err := syscall.OpenProcess(queryLimitedInformation, false, pid)
	if err != nil {
		return desktopProcess{}, false
	}
	defer syscall.CloseHandle(parent)
	created, ok := processCreation(parent)
	if !ok || packageString(parent, "GetPackageFamilyName") != codexFamily {
		return desktopProcess{}, false
	}
	full := packageString(parent, "GetPackageFullName")
	root := packageRoot(full)
	imageProc := kernel.NewProc("QueryFullProcessImageNameW")
	if root == "" || imageProc.Find() != nil {
		return desktopProcess{}, false
	}
	var image [32768]uint16
	size := uint32(len(image))
	if ok, _, _ := imageProc.Call(uintptr(parent), 0, uintptr(unsafe.Pointer(&image[0])), uintptr(unsafe.Pointer(&size))); ok == 0 {
		return desktopProcess{}, false
	}
	proc := desktopProcess{created, full, syscall.UTF16ToString(image[:])}
	return proc, desktopImage(root, proc.image)
}

func packageRoot(full string) string {
	name, err := syscall.UTF16PtrFromString(full)
	pathProc := kernel.NewProc("GetPackagePathByFullName")
	if err != nil || full == "" || pathProc.Find() != nil {
		return ""
	}
	var path [32768]uint16
	size := uint32(len(path))
	if rc, _, _ := pathProc.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&path[0]))); rc != 0 {
		return ""
	}
	return syscall.UTF16ToString(path[:])
}

func packagedCodexCLI() string {
	get := kernel.NewProc("GetPackagesByPackageFamily")
	family, err := syscall.UTF16PtrFromString(codexFamily)
	if err != nil || get.Find() != nil {
		return ""
	}
	// Windows fills a pointer table and caller-owned UTF-16 storage.
	// Do not guess paths under WindowsApps, or use other users' registrations.
	var names [64]*uint16
	var buffer [32768]uint16
	count, length := uint32(len(names)), uint32(len(buffer))
	rc, _, _ := get.Call(uintptr(unsafe.Pointer(family)), uintptr(unsafe.Pointer(&count)),
		uintptr(unsafe.Pointer(&names[0])), uintptr(unsafe.Pointer(&length)), uintptr(unsafe.Pointer(&buffer[0])))
	if rc != 0 || count > uint32(len(names)) || length > uint32(len(buffer)) {
		return ""
	}
	// The full names are consecutive null-terminated strings in buffer.
	var roots []string
	for _, name := range names[:count] {
		for i := uint32(0); i < length; i++ {
			if &buffer[i] == name {
				roots = append(roots, packageRoot(syscall.UTF16ToString(buffer[i:length])))
				break
			}
		}
	}
	runtime.KeepAlive(&buffer)
	return installedResourceCLI(roots)
}

func installedResourceCLI(roots []string) string {
	selected := ""
	for _, root := range roots {
		if !filepath.IsAbs(root) {
			continue
		}
		path := filepath.Join(root, "app", "resources", "codex.exe")
		if info, err := os.Lstat(path); err == nil && info.Mode().IsRegular() {
			if selected != "" && !samePath(selected, path) {
				return ""
			}
			selected = path
		}
	}
	return selected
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

func nativePanelCommand(exe, home string, dirs panelDirs, owner desktopOwner) *exec.Cmd {
	const createNoWindow = 0x08000000
	cmd := exec.Command(exe, "--daemon", "--native-panel")
	cmd.Dir = filepath.Dir(exe)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow, NoInheritHandles: true}
	system := filepath.Join(dirs.windows, "System32")
	temp := filepath.Join(dirs.local, "Temp")
	cmd.Env = []string{
		"TOKENPLAN_DESKTOP_OWNER=" + owner.String(),
		"CODEX_HOME=" + home, "USERPROFILE=" + dirs.profile,
		"LOCALAPPDATA=" + dirs.local, "APPDATA=" + dirs.roaming,
		"SystemRoot=" + dirs.windows, "WINDIR=" + dirs.windows,
		"SystemDrive=" + filepath.VolumeName(dirs.windows),
		"TEMP=" + temp, "TMP=" + temp,
		"PATH=" + strings.Join([]string{system, dirs.windows, filepath.Join(system, "WindowsPowerShell", "v1.0")}, ";"),
	}
	if os.Getenv("TOKENPLAN_NO_UPDATE_CHECK") == "1" {
		cmd.Env = append(cmd.Env, "TOKENPLAN_NO_UPDATE_CHECK=1")
	}
	return cmd
}

var panelShimName = regexp.MustCompile(`(?i)^codex-[0-9]+\.[0-9]+\.[0-9]+\.exe$`)

// connected-profile.json belongs to the Windows installer. It records both
// the registered home and digests before the two copies are deployed there.
func installedPanel(local, exe string) (*os.File, string) {
	exe = panelPath(exe)
	// Desktop may strip CODEX_CLI_PATH before exec. The running image and
	// the installer's hashes are authoritative even when it is absent.
	if configured := os.Getenv("CODEX_CLI_PATH"); configured != "" && !samePath(panelPath(configured), exe) {
		return nil, ""
	}
	if !panelShimName.MatchString(filepath.Base(exe)) {
		return nil, ""
	}
	home := filepath.Dir(filepath.Dir(filepath.Dir(exe)))
	if current := strings.TrimSpace(os.Getenv("CODEX_HOME")); current != "" && !samePath(panelPath(current), home) {
		return nil, ""
	}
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
	if err != nil || json.Unmarshal(data, &state) != nil || state.Phase != "active" || !samePath(panelPath(state.Home), home) {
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

// Expand only DOS short names. Resolving symlinks here would erase the
// evidence openPanelFile needs to reject redirected installation paths.
func panelPath(path string) string {
	if !filepath.IsAbs(path) || len(filepath.VolumeName(path)) != 2 || strings.Contains(path[2:], ":") {
		return ""
	}
	if !strings.Contains(path, "~") {
		return path
	}
	raw, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return ""
	}
	var buf [32768]uint16
	n, err := syscall.GetLongPathName(raw, &buf[0], uint32(len(buf)))
	if err != nil || n == 0 || n >= uint32(len(buf)) {
		return ""
	}
	return syscall.UTF16ToString(buf[:n])
}

func openPanelFile(path string) *os.File {
	path = panelPath(path)
	if path == "" {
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
