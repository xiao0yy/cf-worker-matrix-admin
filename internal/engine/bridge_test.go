package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/xiao0yy/cf-worker-matrix-admin/internal/control"
	"github.com/xiao0yy/cf-worker-matrix-admin/internal/local"
	"github.com/xiao0yy/cf-worker-matrix-admin/internal/management"
)

// Use real SQLite, plan/Compose files, task validation, locks and socket calls.
// Stand in for the VPS Docker daemon and the remote backup repositories.
func TestBridgeUpgrade(t *testing.T) {
	for _, scenario := range []string{"success", "migration", "repeat-migration", "exited", "oom", "digest", "probe", "before", "unclean", "create", "after"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := context.Background()
			e := testEngine(t)
			e.Host.SQLite = sqlite(t)
			r := taskRequest(e, "upgrade-bridge")
			id := func(x string) string { return "sha256:" + strings.Repeat(x, 64) }
			r.Parameters = management.Parameters{Version: "v0.2611.0", ImageDigest: id("b"), CurrentImage: id("1")}
			old := Image{management.BridgeRepository + "@" + id("a"), id("1")}
			next := Image{management.BridgeRepository + "@" + r.Parameters.ImageDigest, id("2")}
			current := old
			root := filepath.Join(e.Host.Root, "generations/move/rebuilt")
			project := filepath.Join(root, "deploy/telegram")
			data := filepath.Join(project, "data")
			write(t, filepath.Join(data, "config.yaml"), "test")
			write(t, filepath.Join(data, "registration.yaml"), "test")
			database(t, filepath.Join(data, "telegram.db"))
			compose := filepath.Join(project, "docker-compose.yml")
			content := "# retain comments\nservices:\n  telegram:\n    image: " + old.Ref + "\n"
			write(t, compose, content)
			write(t, filepath.Join(e.Host.Root, "agent/delivery-confirmation.json"), "{}")
			s := Status{Instance: r.Target, Cluster: e.Cluster, Serving: true, Epoch: 1, Deployment: root, Control: &control.State{ClusterID: e.Cluster, Owner: r.Target, Phase: "ONLINE", Epoch: 1, Revision: 1}}
			var maintenance atomic.Bool
			var starts atomic.Int32
			fakeController(t, e, &s, func(path string) error {
				switch path {
				case "/bridge-begin":
					starts.Add(1)
					s.Control.Phase = "MAINTENANCE"
					s.Control.Operation, _ = json.Marshal(control.FinalOperation{Mode: "bridge-upgrade", ID: r.ID, Source: r.Target, Epoch: 1, Phase: s.Control.Phase})
					maintenance.Store(true)
				case "/bridge-finish":
					s.Control.Phase = "ONLINE"
					s.Control.Operation = json.RawMessage("null")
					maintenance.Store(false)
				default:
					return fmt.Errorf("unexpected action %q", path)
				}
				s.Control.Revision++
				s.Blocked, s.Serving = maintenance.Load(), !maintenance.Load()
				return nil
			})
			real := e.Runner
			var creates, probes, before, after int
			var probeRunning bool
			var probeDir, probeName string
			wantProbes := 1
			if scenario == "migration" || scenario == "repeat-migration" {
				wantProbes = 2
			}
			e.Runner = runFunc(func(ctx context.Context, cmd Command) ([]byte, error) {
				if cmd.Name != e.Host.Docker {
					return real.Run(ctx, cmd)
				}
				a := cmd.Args
				switch a[0] {
				case "pull":
					if a[len(a)-1] != management.BridgeRepository+":v0.2611.0-sha256-"+strings.Repeat("b", 64) {
						t.Fatalf("unreviewed tag: %v", a)
					}
					return nil, nil
				case "image":
					image := next
					if a[2] == old.Ref {
						image = old
					}
					if scenario == "digest" && image == next {
						image.Ref = old.Ref
					}
					return json.Marshal([]map[string]any{{"Id": image.ID, "OS": "linux", "Architecture": "amd64", "RepoDigests": []string{image.Ref}}})
				case "container":
					return []byte("present"), nil
				case "inspect":
					var c Container
					c.ID, c.Image, c.Config.Image = "container", current.ID, current.Ref
					c.State.Running = !maintenance.Load() && !strings.HasPrefix(a[1], "telegram-probe-")
					if strings.HasPrefix(a[1], "telegram-probe-") {
						c.State.Running = probeRunning && scenario != "exited" && scenario != "oom"
						if scenario == "oom" {
							c.State.OOMKilled = true
							c.State.ExitCode = 137
						}
					}
					if scenario == "unclean" && maintenance.Load() {
						c.State.ExitCode = 137
					}
					c.HostConfig.RestartPolicy.Name = "no"
					c.Mounts = append(c.Mounts, struct{ Source, Destination string }{data, "/data"})
					must(t, json.Unmarshal([]byte(`{"Networks":{"test-net":{"IPAddress":"172.30.0.3"}}}`), &c.NetworkSettings))
					return json.Marshal([]Container{c})
				case "network":
					return []byte(`[{"Driver":"bridge","IPAM":{"Config":[{"Subnet":"172.30.0.0/24","Gateway":"172.30.0.1"}]}}]`), nil
				case "run":
					probes++
					args := strings.Join(a, " ")
					if maintenance.Load() || !strings.Contains(args, "--network none") || strings.Contains(args, data+":/data") || a[len(a)-1] != next.Ref {
						t.Fatalf("unsafe probe %v", a)
					}
					if probes > 1 && (probeRunning || probeDir != a[len(a)-2] || probeName == a[3]) {
						t.Fatal("migration recheck must use a fresh container and the same isolated copy")
					}
					probeDir, probeName = a[len(a)-2], a[3]
					probeRunning = true
					if scenario == "probe" {
						return nil, errors.New("probe failed")
					}
					return nil, nil
				case "logs":
					if scenario == "repeat-migration" || (scenario == "migration" && probes == 1) {
						return []byte(bridgeMigrationLog), nil
					}
					return []byte(bridgeCurrentLog), nil
				case "stop", "rm":
					if a[0] == "stop" {
						probeRunning = false
					}
					if !strings.HasPrefix(a[len(a)-1], "telegram-probe-") {
						t.Fatal("unguarded stop", a)
					}
					return nil, nil
				case "compose":
					if a[2] != project {
						t.Fatal("wrong deployment")
					}
					switch a[5] {
					case "config":
						raw, err := os.ReadFile(a[4])
						must(t, err)
						ref := old.Ref
						if strings.Contains(string(raw), next.Ref) {
							ref = next.Ref
						}
						return []byte(fmt.Sprintf(`{"services":{"telegram":{"image":%q,"restart":"no","container_name":"telegram-bridge","volumes":[{"type":"bind","source":%q,"target":"/data"}]}}}`, ref, data)), nil
					case "create":
						creates++
						if !maintenance.Load() || before != 1 || a[len(a)-1] != "telegram" {
							t.Fatalf("unsafe recreate: %v", a)
						}
						if scenario == "create" && creates == 1 {
							return nil, errors.New("create failed")
						}
						current = next
						return nil, nil
					}
				}
				return nil, fmt.Errorf("unexpected Docker call %v", a)
			})
			job := imageJob{Engine: e, savePoint: func(_ context.Context, generation string, image Image, _ checkpointObserver) (string, error) {
				if generation != root || image != current || maintenance.Load() || probes != wantProbes || probeRunning {
					t.Fatal("backup bound to wrong deployment or phase")
				}
				if image == old {
					before++
					if scenario == "before" {
						return "", errors.New("storage failed")
					}
					return strings.Repeat("c", 64), nil
				}
				after++
				if scenario == "after" && after == 1 {
					return "", errors.New("storage failed")
				}
				return strings.Repeat("d", 64), nil
			}}
			must(t, e.taskAuthority(ctx, r))
			result, err := job.run(ctx, r)
			if scenario != "success" && scenario != "migration" && err == nil {
				t.Fatal("fault not detected")
			}
			switch scenario {
			case "repeat-migration", "oom", "exited":
				if probes != wantProbes || starts.Load() != 0 || before != 0 || creates != 0 || current != old || !strings.Contains(err.Error(), "未停机") {
					t.Fatal("failed migration or aborted container passed preflight", err)
				}
				return
			case "digest", "probe", "before":
				if starts.Load() != 0 || creates != 0 || current != old || (scenario == "before" && before != 1) || (scenario == "probe" && probes != 1) {
					t.Fatal("preflight failure changed production or wrong stage", err)
				}
				return
			case "unclean":
				if creates != 0 || !maintenance.Load() || !strings.Contains(err.Error(), "unclean") {
					t.Fatal("unclean stop ignored", err)
				}
				return
			case "create", "after":
				if maintenance.Load() != (scenario == "create") {
					t.Fatal("wrong failure state", err)
				}
				must(t, e.taskAuthority(ctx, r))
				result, err = job.run(ctx, r)
			}
			must(t, err)
			got, err := os.ReadFile(compose)
			must(t, err)
			if string(got) != strings.Replace(content, old.Ref, next.Ref, 1) || current != next || maintenance.Load() || starts.Load() != 1 || before != 1 || probes != wantProbes || (creates == 2) != (scenario == "create") || (after == 2) != (scenario == "after") {
				t.Fatal("incorrect transition or repeated downtime", starts.Load(), before, after, creates)
			}
			receipt := result.(map[string]string)
			if receipt["before_snapshot"] != strings.Repeat("c", 64) || receipt["after_snapshot"] != strings.Repeat("d", 64) {
				t.Fatal("missing recovery points", receipt)
			}
			if _, err = os.Stat(filepath.Join(e.Host.Root, "agent/delivery-confirmation.json")); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("old delivery evidence survived")
			}
			health, err := local.ReadFile(filepath.Join(e.Host.Root, "agent/health.json"), 1<<20)
			if err != nil || !strings.Contains(string(health), next.ID) || !strings.Contains(string(health), id("b")) {
				t.Fatal("new image not reported")
			}
		})
	}
}

func TestBridgeComposeOnlyChangesPinnedReference(t *testing.T) {
	e := testEngine(t)
	cli, err := exec.LookPath("docker")
	if err != nil || exec.Command(cli, "compose", "version").Run() != nil {
		t.Skip("Docker Compose CLI unavailable")
	}
	// Compose may be a per-user plugin on a non-root test runner.
	e.Runner = runFunc(func(ctx context.Context, cmd Command) ([]byte, error) {
		return exec.CommandContext(ctx, cli, cmd.Args...).Output()
	})
	ctx := context.Background()
	project := filepath.Join(e.Host.Root, "deploy/telegram")
	path := filepath.Join(project, "docker-compose.yml")
	oldRef := management.BridgeRepository + "@sha256:" + strings.Repeat("a", 64)
	newRef := management.BridgeRepository + "@sha256:" + strings.Repeat("b", 64)
	original := "services:\n  telegram:\n    image: " + oldRef + "\n    container_name: telegram-bridge\n    restart: \"no\"\n    volumes:\n      - ./data:/data\n"
	write(t, path, original)
	target, _ := management.ImageUpgrade("upgrade-bridge")
	job := imageJob{Engine: e, target: target}
	before, after, err := job.imageCompose(ctx, project, oldRef, newRef)
	must(t, err)
	if string(before) != original || string(after) != strings.Replace(original, oldRef, newRef, 1) {
		t.Fatal("unexpected Compose edits")
	}
	for _, bad := range []string{original + "# " + oldRef, strings.Replace(original, "./data", "./other", 1), strings.Replace(original, "\"no\"", "always", 1)} {
		write(t, path, bad)
		if _, _, err = job.imageCompose(ctx, project, oldRef, newRef); err == nil {
			t.Fatal("unsafe Compose accepted", bad)
		}
	}
}
