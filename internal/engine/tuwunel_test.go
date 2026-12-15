package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/xiao0yy/cf-worker-matrix-admin/internal/control"
	"github.com/xiao0yy/cf-worker-matrix-admin/internal/management"
)

func TestTuwunelUpgrade(t *testing.T) {
	for _, fault := range []string{"success", "downgrade", "index", "label", "backup", "missing-copy", "probe", "lost-manifest", "reopen", "no-checkpoint", "compose", "unclean", "create", "after"} {
		t.Run(fault, func(t *testing.T) {
			ctx := context.Background()
			e := testEngine(t)
			r := taskRequest(e, "upgrade-tuwunel")
			digest := func(c string) string { return "sha256:" + strings.Repeat(c, 64) }
			old := Image{management.TuwunelRepository + "@" + digest("a"), digest("1")}
			next := Image{management.TuwunelRepository + "@" + digest("b"), digest("2")}
			current := old
			r.Parameters = management.Parameters{Version: "v2.10.0", ImageDigest: digest("b"), CurrentImage: old.ID}
			if fault == "downgrade" {
				r.Parameters.Version = "v2.8.0"
			}
			root := filepath.Join(e.Host.Root, "generations/owner/rebuilt")
			project := filepath.Join(root, "deploy/tuwunel")
			compose := filepath.Join(project, "docker-compose.yml")
			data := filepath.Join(project, "data")
			original := "services:\n  tuwunel:\n    image: " + old.Ref + "\n"
			write(t, compose, original)
			live := filepath.Join(data, "001.sst")
			write(t, live, "untouched")
			bundle := filepath.Join(root, "pending/bundle")
			db := filepath.Join(bundle, "payload/database")
			write(t, filepath.Join(db, "CURRENT"), "MANIFEST-1\n")
			write(t, filepath.Join(db, "MANIFEST-1"), "metadata")
			must(t, os.Link(live, filepath.Join(db, "001.sst")))
			s := Status{Instance: r.Target, Cluster: r.Cluster, Epoch: 1, Serving: true, Deployment: root,
				Control: &control.State{ClusterID: r.Cluster, Revision: 1, Epoch: 1, Owner: r.Target, Phase: "ONLINE"}}
			var maintenance atomic.Bool
			var stops atomic.Int32
			fakeController(t, e, &s, func(path string) error {
				switch path {
				case "/tuwunel-begin":
					stops.Add(1)
					maintenance.Store(true)
					s.Control.Phase = "MAINTENANCE"
					s.Control.Operation, _ = json.Marshal(control.FinalOperation{Mode: "tuwunel-upgrade", ID: r.ID, Epoch: 1, Source: r.Target, Phase: "MAINTENANCE"})
				case "/tuwunel-finish":
					maintenance.Store(false)
					s.Control.Phase = "ONLINE"
					s.Control.Operation = json.RawMessage("null")
				default:
					return errors.New("wrong controller action")
				}
				s.Serving, s.Blocked = !maintenance.Load(), maintenance.Load()
				s.Control.Revision++
				return nil
			})
			var before, after, probes, creates int
			var copyPath string
			e.Runner = runFunc(func(_ context.Context, cmd Command) ([]byte, error) {
				a := cmd.Args
				if cmd.Name != e.Host.Docker {
					t.Fatal("unexpected command", cmd.Name)
				}
				switch a[0] {
				case "manifest":
					if a[2] != management.TuwunelRepository+":"+r.Parameters.Version {
						t.Fatal("unapproved tag")
					}
					sha := r.Parameters.ImageDigest
					if fault == "index" {
						sha = digest("c")
					}
					return []byte(fmt.Sprintf(`{"schemaVersion":2,"manifests":[{"platform":{"os":"linux","architecture":"amd64","variant":"v3"},"digest":%q},{"platform":{"os":"linux","architecture":"amd64"},"digest":%q}]}`, r.Parameters.ImageDigest, sha)), nil
				case "pull":
					if a[len(a)-1] != next.Ref || maintenance.Load() {
						t.Fatal(a)
					}
					return nil, nil
				case "image":
					img := old
					if a[2] == next.Ref {
						img = next
					}
					version := "2.10.0"
					if fault == "label" {
						version = "2.9.0"
					}
					return []byte(fmt.Sprintf(`[{"Id":%q,"OS":"linux","Architecture":"amd64","RepoDigests":[%q],"Config":{"Labels":{"org.opencontainers.image.version":%q}}}]`, img.ID, img.Ref, version)), nil
				case "container":
					return []byte("present"), nil
				case "inspect":
					var c Container
					c.State.Running = !maintenance.Load()
					c.ID = a[1]
					if a[1] == "tuwunel" {
						c.Image, c.Config.Image = current.ID, current.Ref
						c.Config.Labels.Version = "2.9.0"
						if current == next {
							c.Config.Labels.Version = "2.10.0"
						}
						c.Mounts = append(c.Mounts, struct{ Source, Destination string }{data, "/var/lib/tuwunel"})
					} else if a[1] != "telegram-bridge" {
						t.Fatal(a)
					}
					c.HostConfig.RestartPolicy.Name = "no"
					if fault == "unclean" && maintenance.Load() {
						c.State.ExitCode = 137
					}
					return json.Marshal([]Container{c})
				case "run":
					probes++
					args := strings.Join(a, " ")
					idx := slices.Index(a, "-v")
					if before != 1 || maintenance.Load() || !strings.Contains(args, "--network none") || !strings.Contains(args, "--read-only") || !strings.Contains(args, next.Ref+" --maintenance") || !strings.HasSuffix(args, "--execute server shutdown") || slices.Contains(a, checkpointCommand) != (probes == 2) || idx < 0 || strings.Contains(args, "S3") {
						t.Fatal("unsafe trial", a)
					}
					dir := strings.TrimSuffix(a[idx+1], ":/var/lib/tuwunel")
					if dir == data || dir == db || (probes == 2 && copyPath != dir) {
						t.Fatal("wrong probe path", dir)
					}
					copyPath = dir
					// Write through the existing inode. A hardlink would damage live data.
					if probes == 1 {
						must(t, os.WriteFile(filepath.Join(dir, "001.sst"), []byte("migrated"), 0600))
					}
					if fault == "lost-manifest" {
						must(t, os.Remove(filepath.Join(dir, "MANIFEST-1")))
					}
					if fault == "probe" || fault == "reopen" && probes == 2 {
						return nil, errors.New("migration error")
					}
					if probes == 2 && fault != "no-checkpoint" {
						write(t, filepath.Join(dir, "checkpoint-restic/CURRENT"), "MANIFEST-2\n")
						write(t, filepath.Join(dir, "checkpoint-restic/MANIFEST-2"), "upgraded")
					}
					return nil, nil
				case "rm":
					if !strings.HasPrefix(a[len(a)-1], "matrix-probe-") {
						t.Fatal(a)
					}
					return nil, nil
				case "compose":
					if a[2] != project {
						t.Fatal("touched non-owner or Telegram Compose")
					}
					if a[5] == "config" {
						raw, err := os.ReadFile(a[4])
						must(t, err)
						ref := old.Ref
						if strings.Contains(string(raw), next.Ref) {
							ref = next.Ref
						}
						return []byte(fmt.Sprintf(`{"services":{"tuwunel":{"container_name":"tuwunel","image":%q,"volumes":[{"type":"bind","source":%q,"target":"/var/lib/tuwunel"}]}}}`, ref, data)), nil
					}
					if a[5] != "create" || a[len(a)-1] != "tuwunel" || !maintenance.Load() || probes != 2 || before != 1 {
						t.Fatal("unsafe recreate", a)
					}
					creates++
					if fault == "create" && creates == 1 {
						return nil, errors.New("failed create")
					}
					current = next
					return nil, nil
				default:
					t.Fatal("unexpected command", a)
					return nil, nil
				}
			})
			job := imageJob{Engine: e, savePoint: func(ctx context.Context, generation string, img Image, observe checkpointObserver) (string, error) {
				if generation != root || img != current || maintenance.Load() {
					t.Fatal("backup in wrong phase")
				}
				if img == old {
					before++
					if fault == "backup" {
						return "", errors.New("backup failed")
					}
					if fault != "missing-copy" {
						observe(ctx, bundle, Metadata{Server: "test.invalid", Images: map[string]Image{"tuwunel": old}})
					}
					if fault == "compose" {
						write(t, compose, original+"# changed\n")
					}
					return strings.Repeat("a", 64), nil
				}
				if observe != nil {
					t.Fatal("unexpected post-upgrade probe")
				}
				after++
				if fault == "after" && after == 1 {
					return "", errors.New("backup failed")
				}
				return strings.Repeat("b", 64), nil
			}}
			must(t, e.taskAuthority(ctx, r))
			result, err := job.run(ctx, r)
			got, readErr := os.ReadFile(live)
			must(t, readErr)
			if string(got) != "untouched" {
				t.Fatal("live SST mutated")
			}
			if copyPath != "" {
				if _, er := os.Stat(copyPath); !os.IsNotExist(er) {
					t.Fatal("leaked trial database")
				}
			}
			if fault != "success" && err == nil {
				t.Fatal("fault not detected")
			}
			switch fault {
			case "unclean":
				if !maintenance.Load() || creates != 0 || !strings.Contains(err.Error(), "unclean") {
					t.Fatal(err)
				}
				return
			case "create", "after":
				if maintenance.Load() != (fault == "create") {
					t.Fatal(err)
				}
				must(t, e.taskAuthority(ctx, r))
				result, err = job.run(ctx, r)
			case "success":
			default:
				if stops.Load() != 0 || creates != 0 || current != old || after != 0 {
					t.Fatal("failed preflight touched production", err)
				}
				if (fault == "reopen" || fault == "no-checkpoint") && probes != 2 {
					t.Fatal("missing second start", err)
				}
				return
			}
			must(t, err)
			if current != next || maintenance.Load() || before != 1 || stops.Load() != 1 || probes != 2 || (creates == 2) != (fault == "create") || (after == 2) != (fault == "after") {
				t.Fatal("wrong phase or replayed downtime", result)
			}
			health, err := os.ReadFile(filepath.Join(e.Host.Root, "agent/health.json"))
			must(t, err)
			if !strings.Contains(string(health), "v2.10.0") || !strings.Contains(string(health), next.ID) || !strings.Contains(string(health), digest("b")) {
				t.Fatal("missing image observation")
			}
		})
	}
}

func TestTuwunelCompose(t *testing.T) {
	cli, err := exec.LookPath("docker")
	if err != nil || exec.Command(cli, "compose", "version").Run() != nil {
		t.Skip("Compose unavailable")
	}
	e := testEngine(t)
	e.Runner = runFunc(func(ctx context.Context, c Command) ([]byte, error) {
		return exec.CommandContext(ctx, cli, c.Args...).Output()
	})
	target, _ := management.ImageUpgrade("upgrade-tuwunel")
	j := imageJob{Engine: e, target: target}
	dir := filepath.Join(e.Host.Root, "deploy/tuwunel")
	old := target.Repository + "@sha256:" + strings.Repeat("a", 64)
	next := target.Repository + "@sha256:" + strings.Repeat("b", 64)
	raw := "# keep\nservices:\n  tuwunel:\n    container_name: tuwunel\n    image: " + old + "\n    restart: 'no'\n    env_file: ./s3/media.env\n    volumes:\n      - ./data:/var/lib/tuwunel\n      - ./appservices:/etc/tuwunel/appservices:ro\n      - ./registration-token:/etc/tuwunel/registration-token:ro\n"
	write(t, filepath.Join(dir, "s3/media.env"), "DO_NOT_INLINE=test\n")
	file := filepath.Join(dir, "docker-compose.yml")
	write(t, file, raw)
	_, out, err := j.imageCompose(context.Background(), dir, old, next)
	must(t, err)
	if string(out) != strings.Replace(raw, old, next, 1) {
		t.Fatal("unexpected Compose changes")
	}
	for _, bad := range []string{strings.Replace(raw, "./data", "./other", 1), raw + "      - /:/unsafe\n", raw + "# " + old, strings.Replace(raw, "'no'", "always", 1)} {
		write(t, file, bad)
		if _, _, err = j.imageCompose(context.Background(), dir, old, next); err == nil {
			t.Fatal("unsafe compose accepted")
		}
	}
}

func TestTuwunelVersionObservation(t *testing.T) {
	e := testEngine(t)
	var c Container
	c.ID = "reviewed"
	c.State.Running = true
	ctx := context.Background()
	reply, calls := "tuwunel 2.9.3\n", 0
	e.Runner = runFunc(func(_ context.Context, cmd Command) ([]byte, error) {
		calls++
		if cmd.Name != e.Host.Docker || !slices.Equal(cmd.Args, []string{"exec", "reviewed", "tuwunel", "--version"}) {
			t.Fatal(cmd)
		}
		return []byte(reply), nil
	})
	c.Config.Labels.Version = "v2.9.3"
	if version := e.tuwunelVersion(ctx, c); version != "v2.9.3" || calls != 0 {
		t.Fatal(version, calls)
	}
	c.Config.Labels.Version = ""
	if version := e.tuwunelVersion(ctx, c); version != "v2.9.3" || calls != 1 {
		t.Fatal(version, calls)
	}
	reply = "tuwunel 2.10.0-rc1"
	if version := e.tuwunelVersion(ctx, c); version != "" || calls != 2 {
		t.Fatal(version, calls)
	}
	c.State.Running = false
	if version := e.tuwunelVersion(ctx, c); version != "" || calls != 2 {
		t.Fatal(version, calls)
	}
	for _, version := range []string{"", "v2.9.3", "v2.9.2", "v1.99.99", "v2.10.0-beta", "v02.10.0"} {
		if newerTuwunel("v2.9.3", version) {
			t.Fatal("not a newer stable version", version)
		}
	}
}
