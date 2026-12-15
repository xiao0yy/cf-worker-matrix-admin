package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/xiao0yy/cf-worker-matrix-admin/internal/local"
)

func copyOwner(source, dest string) error {
	st, err := os.Stat(source)
	if err != nil {
		return err
	}
	if s, ok := st.Sys().(*syscall.Stat_t); ok && os.Geteuid() == 0 {
		return os.Chown(dest, int(s.Uid), int(s.Gid))
	}
	return nil
}
func (e *Engine) probe(ctx context.Context, bundle string, m Metadata, work string) error {
	if err := os.MkdirAll(work, 0700); err != nil {
		return err
	}
	matrix := filepath.Join(work, "database")
	if err := local.CloneRocksDB(ctx, filepath.Join(bundle, "payload/database"), matrix); err != nil {
		return err
	}
	if err := e.probeTuwunel(ctx, matrix, m.Server, m.Images["tuwunel"].Ref, false); err != nil {
		return err
	}
	tg := filepath.Join(work, "telegram")
	if err := local.CopyTree(filepath.Join(bundle, "payload/telegram/data"), tg); err != nil {
		return err
	}
	if err := e.probeTelegram(ctx, tg, m.Images["telegram"].Ref); err != nil {
		return err
	}
	return local.JSON(filepath.Join(work, "result.json"), map[string]any{"database_startup_verified": true, "telegram_database_startup_verified": true, "production_started": false, "network": "none", "consistency": m.Consistency, "telegram_authentication_tested": false})
}

func (e *Engine) probeTuwunel(ctx context.Context, matrix, server, ref string, checkpoint bool) error {
	name := "matrix-probe-" + local.RandomID()
	args := []string{
		"run", "--rm", "--name", name, "--network", "none",
		"--memory", "192m", "--memory-swap", "384m", "--pids-limit", "128", "--cpus", "0.5",
		"--read-only", "--tmpfs", "/tmp:size=16m", "-v", matrix + ":/var/lib/tuwunel",
		"-e", "TUWUNEL_SERVER_NAME=" + server, "-e", "TUWUNEL_DATABASE_PATH=/var/lib/tuwunel",
		"-e", "TUWUNEL_ADDRESS=0.0.0.0", "-e", "TUWUNEL_DB_CACHE_CAPACITY_MB=16",
		"-e", "TUWUNEL_DB_WRITE_BUFFER_CAPACITY_MB=8", "-e", "TUWUNEL_CACHE_CAPACITY_MODIFIER=0.1",
		"-e", "TUWUNEL_DB_POOL_MAX_WORKERS=2", "-e", "TUWUNEL_ALLOW_FEDERATION=false",
		ref, "--maintenance",
	}
	if checkpoint {
		args = append(args, "--execute", checkpointCommand)
	}
	args = append(args, "--execute", "server shutdown")
	if _, err := e.Runner.Run(ctx, Command{Name: e.Host.Docker, Args: args, Timeout: 180 * time.Second}); err != nil {
		// A cancelled CLI process may leave a running container behind.
		_, _ = e.docker(context.Background(), "rm", "-f", name)
		return err
	}
	return nil
}

// mautrix only logs "Database is up to date" when no migration was needed.
// "Upgrading database" is emitted BEFORE the transaction commits. If we see
// it, require a fresh container to reopen the same isolated copy without
// another migration. Never run either container against the live database.
func (e *Engine) probeTelegram(ctx context.Context, tg, ref string) error {
	migrated, err := e.runTelegramProbe(ctx, tg, ref)
	if err != nil || !migrated {
		return err
	}
	again, err := e.runTelegramProbe(ctx, tg, ref)
	if err != nil {
		return fmt.Errorf("桥数据库迁移后重启副本失败: %w", err)
	}
	if again {
		return errors.New("桥数据库副本重启后仍需迁移，未确认迁移成功")
	}
	return nil
}

var (
	logColor = regexp.MustCompile(`\x1b\[[0-9;]*m`)
	// The official default stdout writer uses pretty-colored instead of JSON.
	bridgeLine = regexp.MustCompile(`^\S+ INF (Starting Matrix connector|Starting HTTP listener|Database is up to date|Upgrading database)(?: |$)`)
)

type bridgeLog struct {
	Message string `json:"message"`
	Section string `json:"db_section"`
}

func parseBridgeLine(line string) bridgeLog {
	var event bridgeLog
	if json.Unmarshal([]byte(line), &event) == nil {
		return event
	}
	line = logColor.ReplaceAllString(line, "")
	match := bridgeLine.FindStringSubmatch(line)
	if match == nil {
		return bridgeLog{}
	}
	event = bridgeLog{Message: match[1]}
	for _, field := range strings.Fields(line) {
		if strings.HasPrefix(field, "db_section=") {
			event.Section = strings.TrimPrefix(field, "db_section=")
			break
		}
	}
	return event
}

func bridgeStartup(logs []byte) (migrated bool, waiting error) {
	var connector, state, listener bool
	for _, line := range strings.Split(string(logs), "\n") {
		v := parseBridgeLine(line)
		switch v.Message {
		case "Starting Matrix connector":
			connector = true
		case "Upgrading database":
			if v.Section == "main" || v.Section == "matrix_state" {
				migrated = true
			}
			if connector && v.Section == "matrix_state" {
				state = true
			}
		case "Database is up to date":
			if connector && v.Section == "matrix_state" {
				state = true
			}
		case "Starting HTTP listener":
			listener = state
		}
	}
	switch {
	case !connector:
		return false, errors.New("等待 Matrix 连接器启动，请检查桥配置及 stdout 的 INFO 日志")
	case !state:
		return false, errors.New("等待 Matrix 状态表检查或迁移")
	case !listener:
		return false, errors.New("等待桥数据库检查后的 HTTP 监听启动")
	}
	return migrated, nil
}

func (e *Engine) runTelegramProbe(ctx context.Context, tg, ref string) (bool, error) {
	tgName := "telegram-probe-" + local.RandomID()
	defer e.docker(context.Background(), "rm", "-f", tgName)
	if _, err := e.docker(ctx, "run", "-d", "--name", tgName, "--network", "none", "--read-only", "--memory", "128m", "--memory-swap", "192m", "--pids-limit", "96", "--cpus", "0.5", "--tmpfs", "/tmp:size=16m", "-v", tg+":/data", ref); err != nil {
		return false, err
	}
	var migrated bool
	var failed error
	if err := e.wait(ctx, 45*time.Second, func() error {
		b, err := e.docker(ctx, "logs", tgName)
		if err != nil {
			return err
		}
		c, err := e.inspect(ctx, tgName)
		if err != nil {
			return err
		}
		if c.State.OOMKilled || !c.State.Running || c.State.Restarting {
			failed = fmt.Errorf("桥试运行容器异常退出（退出码 %d，OOM=%t）", c.State.ExitCode, c.State.OOMKilled)
			return nil // stop polling a failed container
		}
		migrated, err = bridgeStartup(b)
		return err
	}); err != nil {
		return false, err
	}
	if failed != nil {
		return false, failed
	}
	if _, err := e.docker(ctx, "stop", "--time", "10", tgName); err != nil {
		return false, err
	}
	c, err := e.inspect(ctx, tgName)
	if err != nil {
		return false, err
	}
	if c.State.Running || c.State.Restarting || c.State.OOMKilled || (c.State.ExitCode != 0 && c.State.ExitCode != 137 && c.State.ExitCode != 143) {
		return false, errors.New("桥试运行容器停止状态异常")
	}
	return migrated, nil
}
