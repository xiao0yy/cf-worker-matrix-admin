package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/xiao0yy/cf-worker-matrix-admin/internal/local"
	"github.com/xiao0yy/cf-worker-matrix-admin/internal/management"
)

// Recheck the stable upstream tag independently of the Worker. Select the
// portable x86-64 baseline, never a CPU-specific v2/v3 variant or the index.
func (e *Engine) verifyTuwunelIndex(ctx context.Context, tag, expected string) error {
	raw, err := e.docker(ctx, "manifest", "inspect", tag)
	if err != nil {
		return fmt.Errorf("读取 Tuwunel 正式版镜像索引失败: %w", err)
	}
	var index struct {
		SchemaVersion int
		Manifests     []struct {
			Digest   string
			Platform struct{ OS, Architecture, Variant string }
		}
	}
	if json.Unmarshal(raw, &index) != nil || index.SchemaVersion != 2 {
		return errors.New("invalid Tuwunel image index")
	}
	var matches []string
	for _, m := range index.Manifests {
		p := m.Platform
		if p.OS == "linux" && p.Architecture == "amd64" && (p.Variant == "" || p.Variant == "v1") {
			matches = append(matches, m.Digest)
		}
	}
	if len(matches) != 1 || matches[0] != expected {
		return errors.New("Tuwunel 正式版的 linux/amd64 摘要与确认的版本不符")
	}
	return nil
}

func tuwunelTag(version string) string {
	tag := "v" + strings.TrimPrefix(strings.TrimSpace(version), "v")
	if management.StableImageVersion(tag) {
		return tag
	}
	return ""
}

func (e *Engine) tuwunelVersion(ctx context.Context, c Container) string {
	if version := tuwunelTag(c.Config.Labels.Version); version != "" {
		return version
	}
	if !c.State.Running || c.State.Restarting {
		return ""
	}
	// Older builds may not carry the OCI version label.
	raw, err := e.Runner.Run(ctx, Command{Name: e.Host.Docker, Args: []string{"exec", c.ID, "tuwunel", "--version"}, Timeout: 10 * time.Second})
	fields := strings.Fields(string(raw))
	if err != nil || len(fields) != 2 || fields[0] != "tuwunel" {
		return ""
	}
	return tuwunelTag(fields[1])
}

func newerTuwunel(current, next string) bool {
	if !management.StableImageVersion(current) || !management.StableImageVersion(next) {
		return false
	}
	parts := func(v string) []int {
		p := make([]int, 3)
		fmt.Sscanf(v, "v%d.%d.%d", &p[0], &p[1], &p[2])
		return p
	}
	return slices.Compare(parts(next), parts(current)) > 0
}

// An online RocksDB checkpoint can share SST inodes with the live database.
// Never give a candidate image write access to those inodes, even in isolation.
func (e *Engine) testTuwunel(ctx context.Context, bundle string, m Metadata, ref string) error {
	src := filepath.Join(bundle, "payload/database")
	if err := local.SafePath(src); err != nil {
		return err
	}
	size, err := treeSize(src)
	if err != nil {
		return err
	}
	if size == 0 || m.Server == "" {
		return errors.New("缺少 RocksDB 检查点或服务器名称")
	}
	if err = requireSpace(bundle, size+(1<<30)); err != nil {
		return err
	}
	// Keep scratch within this backup attempt for crash cleanup.
	work, err := os.MkdirTemp(filepath.Dir(bundle), "tuwunel-check-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	db := filepath.Join(work, "database")
	if err = local.CopyTreeContext(ctx, src, db); err != nil {
		return err
	}
	if err = checkRocksManifest(db); err != nil {
		return err
	}
	if err = e.probeTuwunel(ctx, db, m.Server, ref, false); err != nil {
		return err
	}
	// Reopen the migrated copy and exercise the actual backup command.
	// A zero exit code alone cannot prove that an admin command succeeded.
	if err = checkRocksManifest(db); err != nil {
		return err
	}
	checkpoint := filepath.Join(db, "checkpoint-restic")
	if _, err = os.Lstat(checkpoint); !errors.Is(err, os.ErrNotExist) {
		return errors.New("试运行副本包含意外的旧检查点")
	}
	if err = e.probeTuwunel(ctx, db, m.Server, ref, true); err != nil {
		return fmt.Errorf("重启数据库副本失败: %w", err)
	}
	if err = checkRocksManifest(checkpoint); err != nil {
		return fmt.Errorf("新版未能创建可识别的 RocksDB 检查点: %w", err)
	}
	return nil
}
