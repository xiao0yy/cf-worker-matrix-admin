package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/xiao0yy/cf-worker-matrix-admin/internal/control"
	"github.com/xiao0yy/cf-worker-matrix-admin/internal/local"
	"github.com/xiao0yy/cf-worker-matrix-admin/internal/management"
)

func imageAuthority(s Status, r management.Request) error {
	c := s.Control
	if c == nil || s.Cluster != r.Cluster || s.Instance != r.Target || s.Epoch != r.Expected.Epoch ||
		c.Owner != r.Target || c.Epoch != s.Epoch || s.Final != nil ||
		(s.Handover != nil && s.Handover.Phase != "ONLINE" && s.Handover.Phase != "CANCELLED") {
		return errors.New("image upgrade requires the same current owner and epoch")
	}
	if control.ImageMaintenance(*c, r) && s.Blocked && !s.Serving {
		return nil
	}
	// The +2 case can only finish a missing post-upgrade backup. The caller
	// checks the durable plan and actual container before taking that path.
	if c.Phase == "ONLINE" && !s.Blocked && s.Serving &&
		(c.Revision == r.Expected.Revision || c.Revision == r.Expected.Revision+2) {
		return nil
	}
	return errors.New("image upgrade authority changed or service unavailable")
}

func (e imageJob) reference(p management.Parameters) string {
	return e.target.Repository + "@" + p.ImageDigest
}

// Resolve the versioned registry tag again on the VPS, then use only the
// approved digest. Docker image IDs are config hashes, not registry digests.
func (e imageJob) pullImage(ctx context.Context, p management.Parameters) (string, error) {
	tag := e.target.Repository + ":" + p.Version
	if e.target.Key == "bridge" {
		tag += "-sha256-" + strings.TrimPrefix(p.ImageDigest, "sha256:")
	} else {
		if err := e.verifyTuwunelIndex(ctx, tag, p.ImageDigest); err != nil {
			return "", err
		}
		tag = e.reference(p)
	}
	if _, err := e.docker(ctx, "pull", "--platform", "linux/amd64", tag); err != nil {
		return "", err
	}
	raw, err := e.docker(ctx, "image", "inspect", tag)
	if err != nil {
		return "", err
	}
	var images []struct {
		ID          string
		RepoDigests []string
		Config      struct {
			Labels struct {
				Version string `json:"org.opencontainers.image.version"`
			}
		}
	}
	if json.Unmarshal(raw, &images) != nil || len(images) != 1 || !management.ImageDigest(images[0].ID) ||
		images[0].ID == p.CurrentImage {
		return "", errors.New("目标镜像无效或已在使用")
	}
	if e.target.Key == "tuwunel" && tuwunelTag(images[0].Config.Labels.Version) != p.Version {
		return "", errors.New("Tuwunel 镜像版本与确认的版本不符")
	}
	for _, ref := range images[0].RepoDigests {
		if ref == e.reference(p) {
			image := Image{ref, images[0].ID}
			return image.ID, e.checkImage(ctx, image, false)
		}
	}
	return "", errors.New("镜像标签与确认的摘要不符")
}

// Preserve the original Compose file (including comments, interpolations and
// relative paths). Refuse an indirect or ambiguous image instead of flattening
// environment values into a new Compose file.
func (e imageJob) imageCompose(ctx context.Context, project, oldRef, newRef string) ([]byte, []byte, error) {
	source := filepath.Join(project, "docker-compose.yml")
	original, err := local.ReadFile(source, 1<<20)
	if err != nil {
		return nil, nil, err
	}
	if bytes.Count(original, []byte(oldRef)) != 1 {
		return nil, nil, errors.New("Compose 必须直接且仅一次引用当前镜像摘要")
	}
	updated := bytes.Replace(original, []byte(oldRef), []byte(newRef), 1)
	temp := filepath.Join(project, "."+e.target.Key+"-"+local.RandomID()+".yml")
	if err = local.Atomic(temp, updated, 0600); err != nil {
		return nil, nil, err
	}
	defer os.Remove(temp)
	config := func(file, ref string) (map[string]any, error) {
		raw, err := e.docker(ctx, "compose", "--project-directory", project, "-f", file, "config", "--format", "json")
		if err != nil {
			return nil, err
		}
		var doc map[string]any
		if err = json.Unmarshal(raw, &doc); err != nil {
			return nil, err
		}
		services, _ := doc["services"].(map[string]any)
		svc, _ := services[e.target.Service].(map[string]any)
		volumes, _ := svc["volumes"].([]any)
		if len(services) != 1 || svc["image"] != ref || svc["build"] != nil || svc["container_name"] != e.target.Container ||
			(svc["restart"] != nil && svc["restart"] != "no") {
			return nil, errors.New("unsupported Compose service or restart policy")
		}
		mounts := serviceMounts(e.target.Service)
		seen := map[string]bool{}
		for _, raw := range volumes {
			mount, _ := raw.(map[string]any)
			dest, _ := mount["target"].(string)
			rel, ok := mounts[dest]
			if !ok || seen[dest] || mount["type"] != "bind" || mount["source"] != filepath.Join(project, rel) ||
				(dest == e.target.Mount && mount["read_only"] == true) {
				return nil, errors.New("unexpected service data mount")
			}
			seen[dest] = true
		}
		if !seen[e.target.Mount] {
			return nil, errors.New("service data mount missing")
		}
		delete(svc, "image")
		return doc, nil
	}
	before, err := config(source, oldRef)
	if err != nil {
		return nil, nil, err
	}
	after, err := config(temp, newRef)
	if err != nil {
		return nil, nil, err
	}
	if !sameJSON(before, after) {
		return nil, nil, errors.New("unexpected Compose changes besides the image")
	}
	return original, updated, nil
}

func (e *Engine) testBridge(ctx context.Context, project, ref string) error {
	work, err := os.MkdirTemp(filepath.Join(e.Host.Root, "agent"), "bridge-check-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	if _, err = e.telegramSnapshot(ctx, project, work, false); err != nil {
		return err
	}
	return e.probeTelegram(ctx, filepath.Join(work, "data"), ref)
}

// Called under the generation's backup lock. A previous interrupted upload
// may complete first. Never count that as the requested new configuration.
func (e imageJob) imageBackup(ctx context.Context, root string, expected Image, observe checkpointObserver) (string, error) {
	producer := *e.Engine
	producer.Progress = nil
	for attempt := 0; attempt < 2; attempt++ {
		if err := producer.backupWithCheckpoint(ctx, root, "", false, observe); err != nil {
			return "", err
		}
		raw, err := local.ReadFile(filepath.Join(backupBase(root, ""), "last-success.json"), 1<<20)
		if err != nil {
			return "", err
		}
		var receipt struct {
			Snapshot string `json:"snapshot_id"`
			Resumed  bool   `json:"resumed"`
		}
		if err = json.Unmarshal(raw, &receipt); err != nil {
			return "", err
		}
		if receipt.Resumed {
			continue
		}
		if observe != nil {
			// Pending cleanup would prevent a fresh post-upgrade backup.
			var workspace backupWorkspace
			if err = local.ReadJSON(filepath.Join(backupBase(root, ""), "workspace.json"), &workspace); err != nil || workspace.State != "CLEANED" {
				return "", errors.New("升级前备份已发布，但临时数据尚未清理，请检查备份回收状态")
			}
		}
		point, _, err := e.readPoint(ctx, "", "")
		if err != nil {
			return "", err
		}
		if point.Snapshot != receipt.Snapshot || point.Images[e.target.Service] != expected {
			return "", errors.New("published backup does not match service image")
		}
		return point.Snapshot, nil
	}
	return "", errors.New("需要新的备份，不能用旧配置续传代替")
}

func (e *Engine) imageLock(ctx context.Context, path string) (func(), error) {
	var unlock func()
	var lockErr error
	err := e.wait(ctx, 15*time.Minute, func() error {
		var err error
		unlock, err = local.Lock(path)
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return err
		}
		lockErr = err
		return nil
	})
	if err != nil {
		return nil, err
	}
	return unlock, lockErr
}

type imageJob struct {
	*Engine
	target    management.ImageTarget
	savePoint func(context.Context, string, Image, checkpointObserver) (string, error)
}

func (e imageJob) run(ctx context.Context, r management.Request) (any, error) {
	if err := r.Validate(); err != nil {
		return nil, err
	}
	target, ok := management.ImageUpgrade(r.Action)
	if !ok {
		return nil, errors.New("unsupported image upgrade")
	}
	e.target = target
	if e.savePoint == nil {
		e.savePoint = e.imageBackup
	}
	e.progress(e.target.Key + "-wait")
	unlock, err := e.imageLock(ctx, filepath.Join(e.Host.Root, "agent/operation.lock"))
	if err != nil {
		return nil, err
	}
	defer unlock()
	if _, err = os.Stat(filepath.Join(e.Host.Root, "agent/pending-update.json")); !errors.Is(err, os.ErrNotExist) {
		return nil, errors.New("请先完成运行程序升级")
	}
	root, s, err := e.active(ctx)
	if err != nil {
		return nil, err
	}
	if err = imageAuthority(s, r); err != nil {
		return nil, err
	}
	var cfg control.Config
	if err = local.ReadJSON(e.controlConfig(), &cfg); err != nil {
		return nil, err
	}
	project := filepath.Join(root, "deploy", e.target.Service)
	path := filepath.Join(cfg.StateDir, e.target.Key, r.ID+".json")
	ref := e.reference(r.Parameters)
	var plan control.ImagePlan
	initial := s.Control.Revision == r.Expected.Revision
	if initial {
		current, err := e.inspect(ctx, e.target.Container)
		if err != nil {
			return nil, err
		}
		previous, err := e.image(ctx, current)
		if err != nil {
			return nil, err
		}
		if previous.ID != r.Parameters.CurrentImage || current.HostConfig.RestartPolicy.Name != "no" ||
			current.mount(e.target.Mount) != filepath.Join(project, "data") || !current.State.Running || current.State.Restarting {
			return nil, errors.New("当前容器、挂载或重启策略已变化")
		}
		if e.target.Key == "tuwunel" && !newerTuwunel(e.tuwunelVersion(ctx, current), r.Parameters.Version) {
			return nil, errors.New("无法确认目标 Tuwunel 版本高于当前版本")
		}
		e.progress(e.target.Key + "-pull")
		target, err := e.pullImage(ctx, r.Parameters)
		if err != nil {
			return nil, err
		}
		original, updated, err := e.imageCompose(ctx, project, previous.Ref, ref)
		if err != nil {
			return nil, err
		}
		if e.target.Key == "bridge" {
			e.progress("bridge-probe")
			if err = e.testBridge(ctx, project, ref); err != nil {
				return nil, fmt.Errorf("新版桥隔离试运行失败，未停机: %w", err)
			}
		}
		plan = control.ImagePlan{Request: r, OldRef: previous.Ref, ImageID: target, Original: local.Digest(original), Updated: local.Digest(updated)}
	} else if err = local.ReadJSON(path, &plan); err != nil || !plan.Valid() || !sameJSON(plan.Request, r) {
		return nil, errors.New("缺少原升级记录或任务不匹配")
	}
	e.progress(e.target.Key + "-wait")
	releaseBackup, err := e.imageLock(ctx, filepath.Join(backupBase(root, ""), "operation.lock"))
	if err != nil {
		return nil, err
	}
	defer releaseBackup()
	if initial {
		e.progress(e.target.Key + "-backup-before")
		previous := Image{plan.OldRef, r.Parameters.CurrentImage}
		var observe checkpointObserver
		var probeErr error
		if e.target.Key == "tuwunel" {
			probeErr = errors.New("没有与当前镜像匹配的新检查点")
			observe = func(ctx context.Context, bundle string, meta Metadata) {
				if meta.Images["tuwunel"] != previous {
					return
				}
				e.progress("tuwunel-probe")
				probeErr = e.testTuwunel(ctx, bundle, meta, ref)
			}
		}
		plan.Snapshot, err = e.savePoint(ctx, root, previous, observe)
		if err != nil {
			return nil, fmt.Errorf("升级前备份失败，未停机: %w", err)
		}
		if probeErr != nil {
			return map[string]string{"before_snapshot": plan.Snapshot}, fmt.Errorf("Tuwunel 隔离试运行失败，未停机: %w", probeErr)
		}
		if !plan.Valid() {
			return nil, errors.New("invalid image upgrade plan")
		}
		if hash, er := local.FileHash(filepath.Join(project, "docker-compose.yml")); er != nil || hash != plan.Original {
			return nil, errors.New("升级准备期间 Compose 已更改，请重新检查")
		}
		if err = local.JSON(path, plan); err != nil {
			return nil, err
		}
	}
	return e.applyImage(ctx, root, project, path, plan, initial)
}

// From reservation through rebinding, cancellation must not strand the
// instance between replacing its container and updating its admission guard.
func (e imageJob) applyImage(ctx context.Context, root, project, path string, p control.ImagePlan, initial bool) (any, error) {
	r := p.Request
	result := map[string]string{"version": r.Parameters.Version, "before_snapshot": p.Snapshot, "image_id": p.ImageID}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	critical, cancel := context.WithTimeout(context.WithoutCancel(ctx), 85*time.Minute)
	defer cancel()
	if initial {
		e.progress(e.target.Key + "-stop")
		if err := e.action(critical, e.target.Key+"-begin", r.ID, r.Target, r.Expected.Epoch); err != nil {
			return result, err
		}
	}
	s, err := e.status(critical)
	if err != nil {
		return result, err
	}
	if s.Control == nil {
		return result, errors.New("image maintenance authority unavailable")
	}
	if control.ImageMaintenance(*s.Control, r) {
		if err = e.replaceImage(critical, project, path, p); err != nil {
			return result, fmt.Errorf("%s 升级停在维护阶段，请核对后重试原任务，升级前备份 %s: %w", e.target.Name, p.Snapshot, err)
		}
	} else if s.Control.Revision != r.Expected.Revision+2 || !p.Stopped {
		return result, errors.New("未取得本次镜像升级的维护权限")
	}
	e.progress(e.target.Key + "-health")
	if err = e.wait(critical, 3*time.Minute, func() error {
		live, err := e.status(critical)
		if err != nil {
			return err
		}
		if err = imageAuthority(live, r); err != nil || live.Control.Revision != r.Expected.Revision+2 {
			return errors.New("等待同一归属实例健康上线，如已人工停用请先核对状态")
		}
		return nil
	}); err != nil {
		return result, err
	}
	current, err := e.inspect(critical, e.target.Container)
	if err != nil {
		return result, err
	}
	expected := Image{e.reference(r.Parameters), p.ImageID}
	hash, err := local.FileHash(filepath.Join(project, "docker-compose.yml"))
	if err != nil || hash != p.Updated || !current.State.Running || current.State.Restarting ||
		current.Config.Image != expected.Ref || current.Image != expected.ID || current.mount(e.target.Mount) != filepath.Join(project, "data") {
		return result, errors.New("当前容器与本次升级记录不符，未发布新版配置")
	}
	if e.target.Key == "tuwunel" && e.tuwunelVersion(critical, current) != r.Parameters.Version {
		return result, errors.New("上线后的 Tuwunel 版本与目标不符")
	}
	if _, err = e.Health(critical); err != nil {
		return result, err
	}
	e.progress(e.target.Key + "-backup-after")
	snapshot, err := e.savePoint(ctx, root, expected, nil)
	if err != nil {
		return result, fmt.Errorf("%s 新版已启动，升级后备份失败。重试原任务只补备份: %w", e.target.Name, err)
	}
	result["after_snapshot"] = snapshot
	return result, nil
}

func (e imageJob) replaceImage(ctx context.Context, project, path string, p control.ImagePlan) error {
	r := p.Request
	ref := e.reference(r.Parameters)
	check := func() error {
		s, err := e.status(ctx)
		if err != nil {
			return err
		}
		if s.Control == nil || !control.ImageMaintenance(*s.Control, r) || !s.Blocked || s.Serving || s.Epoch != r.Expected.Epoch || s.Instance != r.Target {
			return errors.New("image maintenance no longer owns the stopped instance")
		}
		return nil
	}
	e.progress(e.target.Key + "-stop")
	if !p.Stopped {
		// Each controller stop allows up to 35 minutes. Only a still-running
		// writer is transient. Identity and exit failures require inspection.
		var failure error
		if err := e.wait(ctx, 72*time.Minute, func() error {
			if failure = check(); failure != nil {
				return nil
			}
			for _, name := range []string{"telegram-bridge", "tuwunel"} {
				c, err := e.inspect(ctx, name)
				if err != nil {
					failure = err
					return nil
				}
				if name == e.target.Container && (c.Image != r.Parameters.CurrentImage || c.Config.Image != p.OldRef || c.mount(e.target.Mount) != filepath.Join(project, "data")) {
					failure = errors.New("service container changed before shutdown")
					return nil
				}
				if c.State.Running {
					return errors.New("waiting for clean shutdown of " + name)
				}
				if !c.cleanStop() {
					failure = errors.New("unclean shutdown of " + name)
					return nil
				}
			}
			return nil
		}); err != nil {
			return err
		}
		if failure != nil {
			return failure
		}
		if err := check(); err != nil {
			return err
		}
		p.Stopped = true
		if err := local.JSON(path, p); err != nil {
			return err
		}
	}
	e.progress(e.target.Key + "-recreate")
	if err := e.checkImage(ctx, Image{ref, p.ImageID}, true); err != nil {
		return err
	}
	if err := check(); err != nil {
		return err
	}
	compose := filepath.Join(project, "docker-compose.yml")
	hash, err := local.FileHash(compose)
	if err != nil {
		return err
	}
	switch hash {
	case p.Original:
		_, next, err := e.imageCompose(ctx, project, p.OldRef, ref)
		if err != nil {
			return err
		}
		if local.Digest(next) != p.Updated {
			return errors.New("service configuration changed; refusing overwrite")
		}
		if err = local.Atomic(compose, next, 0600); err != nil {
			return err
		}
	case p.Updated: // A retry may already have replaced Compose.
	default:
		return errors.New("service Compose file changed outside this upgrade")
	}
	if _, err = e.compose(ctx, project, "create", "--force-recreate", "--no-build", "--pull", "never", e.target.Service); err != nil {
		return err
	}
	candidate, err := e.inspect(ctx, e.target.Container)
	if err != nil {
		return err
	}
	if !candidate.cleanStop() || candidate.Image != p.ImageID || candidate.Config.Image != ref || candidate.HostConfig.RestartPolicy.Name != "no" ||
		candidate.mount(e.target.Mount) != filepath.Join(project, "data") {
		return errors.New("new service container identity, mount or restart policy differs")
	}
	for _, name := range []string{"delivery-confirmation.json", "health.json"} {
		if err = os.Remove(filepath.Join(e.Host.Root, "agent", name)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	e.progress(e.target.Key + "-bind")
	if err = check(); err != nil {
		return err
	}
	if err = e.wait(ctx, 30*time.Second, func() error {
		s, err := e.status(ctx)
		if err != nil {
			return err
		}
		if s.Action != "" {
			return errors.New("waiting for controller to finish stopping writers")
		}
		return nil
	}); err != nil {
		return err
	}
	return e.action(ctx, e.target.Key+"-finish", r.ID, r.Target, r.Expected.Epoch)
}
