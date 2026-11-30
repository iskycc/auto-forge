package executor

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

var (
	immutableImagePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/:\-]*@sha256:[a-f0-9]{64}$`)
	containerUserPattern  = regexp.MustCompile(`^[1-9][0-9]{0,9}(?::[1-9][0-9]{0,9})?$`)
	containerIDPattern    = regexp.MustCompile(`^[a-f0-9]{12,64}$`)
)

var ErrContainerProcessNotStarted = errors.New("container process has not started")

func validateContainerPolicy(policy ContainerPolicy, spec Spec) error {
	if !filepath.IsAbs(policy.RuntimeExecutable) {
		return errors.New("container runtime executable must be an absolute path")
	}
	switch filepath.Base(policy.RuntimeExecutable) {
	case "docker", "nerdctl", "podman":
	default:
		return errors.New("container runtime must be docker, nerdctl, or podman")
	}
	if !immutableImagePattern.MatchString(policy.ImageReference) {
		return errors.New("container image must use an immutable sha256 digest")
	}
	if !filepath.IsAbs(policy.SeccompProfile) {
		return errors.New("container seccomp profile must be an absolute path")
	}
	if !containerUserPattern.MatchString(policy.User) {
		return errors.New("container user must be an explicit non-root numeric uid[:gid]")
	}
	if !filepath.IsAbs(spec.Command.Executable) {
		return errors.New("container command executable must be an absolute in-container path")
	}
	if spec.Limits.CPUMillicores <= 0 || spec.Limits.MemoryBytes <= 0 || spec.Limits.ProcessCount <= 0 {
		return errors.New("container execution requires positive CPU, memory, and process limits")
	}
	for name, value := range spec.Environment {
		if strings.ContainsAny(name, "\r\n=") || strings.ContainsAny(value, "\r\n") {
			return fmt.Errorf("container environment entry %q cannot contain line breaks", name)
		}
	}
	return nil
}

type containerExecution struct {
	command         Command
	idFile          string
	environmentFile string
	workspace       string
}

func containerRuntimeEnvironment() []string {
	return []string{"PATH=/usr/bin:/bin"}
}

func containerCommand(
	spec Spec,
	workspace string,
	policy ContainerPolicy,
) (*containerExecution, error) {
	if strings.Contains(workspace, ",") {
		return nil, errors.New("container workspace path cannot contain a comma")
	}
	if err := requireRegularFile(policy.SeccompProfile); err != nil {
		return nil, fmt.Errorf("validate container seccomp profile: %w", err)
	}
	if err := requireExecutableFile(policy.RuntimeExecutable); err != nil {
		return nil, fmt.Errorf("validate container runtime: %w", err)
	}
	temporaryDirectory := filepath.Dir(workspace)
	environmentFile, err := writeContainerEnvironment(temporaryDirectory, spec.Environment)
	if err != nil {
		return nil, err
	}
	containerIDFile, err := reserveContainerIDFile(temporaryDirectory)
	if err != nil {
		return nil, errors.Join(err, os.Remove(environmentFile))
	}
	workDirectory := "/workspace"
	if spec.Command.CwdRelative != "" {
		workDirectory += "/" + filepath.ToSlash(spec.Command.CwdRelative)
	}
	arguments := []string{
		"run",
		"--rm",
		"--cidfile=" + containerIDFile,
		"--network=none",
		"--read-only",
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges",
		"--security-opt=seccomp=" + policy.SeccompProfile,
		"--pids-limit=" + strconv.FormatInt(spec.Limits.ProcessCount, 10),
		"--memory=" + strconv.FormatInt(spec.Limits.MemoryBytes, 10),
		"--cpus=" + strconv.FormatFloat(float64(spec.Limits.CPUMillicores)/1000, 'f', 3, 64),
		"--user=" + policy.User,
		// --mount bind mounts are writable by default. The Docker/Podman long
		// syntax accepts readonly/ro but not the -v-only bare rw option.
		"--mount=type=bind,src=" + workspace + ",dst=/workspace",
		"--workdir=" + workDirectory,
		"--env-file=" + environmentFile,
		"--tmpfs=/tmp:rw,noexec,nosuid,size=67108864",
		policy.ImageReference,
		spec.Command.Executable,
	}
	arguments = append(arguments, spec.Command.Args...)
	return &containerExecution{
		command:         Command{Executable: policy.RuntimeExecutable, Args: arguments},
		idFile:          containerIDFile,
		environmentFile: environmentFile,
		workspace:       workspace,
	}, nil
}

func (container *containerExecution) cleanup() error {
	return cleanupContainer(container.command.Executable, container.idFile, container.environmentFile)
}

func (container *containerExecution) processIdentity(ctx context.Context) (ProcessIdentity, error) {
	rawID, err := os.ReadFile(container.idFile)
	if errors.Is(err, os.ErrNotExist) {
		return ProcessIdentity{}, ErrContainerProcessNotStarted
	}
	if err != nil {
		return ProcessIdentity{}, fmt.Errorf("read running container ID: %w", err)
	}
	id := strings.TrimSpace(string(rawID))
	if !containerIDPattern.MatchString(id) {
		return ProcessIdentity{}, errors.New("container runtime wrote an invalid container id")
	}
	inspectCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	command := exec.CommandContext(inspectCtx, container.command.Executable, "inspect", "--format", "{{.State.Pid}}", id)
	command.Env = containerRuntimeEnvironment()
	pidText, err := command.Output()
	if err != nil {
		return ProcessIdentity{}, fmt.Errorf("read container process PID: %w", err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(pidText)))
	if err != nil || pid < 0 {
		return ProcessIdentity{}, errors.New("container runtime reported an invalid process PID")
	}
	if pid == 0 {
		return ProcessIdentity{}, ErrContainerProcessNotStarted
	}
	identity, err := ReadProcessIdentity(pid)
	if err != nil {
		return ProcessIdentity{}, fmt.Errorf("read container process identity: %w", err)
	}
	// A runtime may report a PID in another namespace or on another host.
	// Confirm this process sees the exact workspace bind-mounted for the attempt.
	hostWorkspace, hostErr := os.Stat(container.workspace)
	mountedWorkspace, mountErr := os.Stat(filepath.Join("/proc", strconv.Itoa(pid), "root", "workspace"))
	if err := errors.Join(hostErr, mountErr); err != nil {
		return ProcessIdentity{}, fmt.Errorf("verify container process workspace: %w", err)
	}
	if !os.SameFile(hostWorkspace, mountedWorkspace) {
		return ProcessIdentity{}, errors.New("container process workspace does not match the attempt")
	}
	return identity, nil
}

func reserveContainerIDFile(directory string) (string, error) {
	file, err := os.CreateTemp(directory, ".autoforge-container-id-")
	if err != nil {
		return "", fmt.Errorf("reserve container id file: %w", err)
	}
	path := file.Name()
	if err := file.Close(); err != nil {
		_ = os.Remove(path)
		return "", fmt.Errorf("close reserved container id file: %w", err)
	}
	if err := os.Remove(path); err != nil {
		return "", fmt.Errorf("prepare container id file: %w", err)
	}
	return path, nil
}

func cleanupContainer(runtimeExecutable, containerIDFile, environmentFile string) error {
	containerIDBytes, readErr := os.ReadFile(containerIDFile)
	containerID := strings.TrimSpace(string(containerIDBytes))
	var cleanupErr error
	if readErr == nil && containerID != "" {
		if containerIDPattern.MatchString(containerID) {
			cleanupErr = forceRemoveContainer(runtimeExecutable, containerID)
		} else {
			cleanupErr = errors.New("container runtime wrote an invalid container id")
		}
	} else if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
		cleanupErr = fmt.Errorf("read container id file: %w", readErr)
	}
	for _, path := range []string{containerIDFile, environmentFile} {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			cleanupErr = errors.Join(cleanupErr, fmt.Errorf("remove container temporary file: %w", err))
		}
	}
	return cleanupErr
}

func forceRemoveContainer(runtimeExecutable, containerID string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, runtimeExecutable, "rm", "--force", containerID)
	command.Env = containerRuntimeEnvironment()
	output, err := command.CombinedOutput()
	if err == nil || containerAlreadyRemoved(output) {
		return nil
	}
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return errors.New("force remove container timed out")
	}
	return fmt.Errorf("force remove container %q: %w: %s", containerID, err, strings.TrimSpace(string(output)))
}

func containerAlreadyRemoved(output []byte) bool {
	normalized := strings.ToLower(string(output))
	return strings.Contains(normalized, "no such container") ||
		strings.Contains(normalized, "container not found") ||
		strings.Contains(normalized, "does not exist")
}

func writeContainerEnvironment(directory string, environment map[string]string) (string, error) {
	file, err := os.CreateTemp(directory, ".autoforge-container-env-")
	if err != nil {
		return "", fmt.Errorf("create container environment file: %w", err)
	}
	path := file.Name()
	if err := file.Chmod(0o600); err != nil {
		file.Close()
		_ = os.Remove(path)
		return "", fmt.Errorf("secure container environment file: %w", err)
	}
	names := make([]string, 0, len(environment))
	for name := range environment {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		if _, err := fmt.Fprintf(file, "%s=%s\n", name, environment[name]); err != nil {
			file.Close()
			_ = os.Remove(path)
			return "", fmt.Errorf("write container environment file: %w", err)
		}
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(path)
		return "", fmt.Errorf("close container environment file: %w", err)
	}
	return path, nil
}

func requireRegularFile(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("path is not a regular file")
	}
	return nil
}

func requireExecutableFile(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0o111 == 0 {
		return errors.New("path is not an executable regular file")
	}
	return nil
}
