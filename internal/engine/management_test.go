package engine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/xiao0yy/cf-worker-matrix-admin/internal/control"
	"github.com/xiao0yy/cf-worker-matrix-admin/internal/local"
	"github.com/xiao0yy/cf-worker-matrix-admin/internal/management"
	"github.com/xiao0yy/cf-worker-matrix-admin/internal/payload"
	"github.com/xiao0yy/cf-worker-matrix-admin/internal/release"
)

func (s *memoryObjects) List(_ context.Context, prefix string) ([]string, error) {
	var keys []string
	for k := range s.data {
		if strings.HasPrefix(k, prefix) {
			keys = append(keys, k)
		}
	}
	return keys, nil
}
func taskRequest(e *Engine, action string) management.Request {
	return management.Request{ID: "job-one", Cluster: e.Cluster, Target: "node-a", Action: action, Created: e.stamp(), Expected: management.Expected{Revision: 1, Epoch: 1, Owner: "node-a", Phase: "ONLINE"}}
}
func TestTasksInterruptInsteadOfReplayingAndCancelBeforeSideEffects(t *testing.T) {
	for _, initial := range []string{"RUNNING", "QUEUED"} {
		t.Run(initial, func(t *testing.T) {
			e := testEngine(t)
			s := Status{Cluster: e.Cluster, Instance: "node-a", Epoch: 1, Blocked: true, Control: &control.State{Revision: 1, Epoch: 1, Owner: "node-a", Phase: "ONLINE"}}
			fakeController(t, e, &s, nil)
			e.Store = &memoryObjects{data: map[string][]byte{}}
			e.Runner = runFunc(func(context.Context, Command) ([]byte, error) { return nil, errors.New("no business mutation allowed") })
			task := management.Task{Schema: 1, Request: taskRequest(e, "backup-now"), State: initial, Stage: "checkpoint-and-upload", Updated: e.stamp()}
			must(t, local.JSON(management.Path(e.Host.Root, task.Request.ID), task))
			if initial == "QUEUED" {
				must(t, management.Cancel(e.Host.Root, task.Request.ID))
			}
			must(t, e.Tasks(context.Background()))
			got, err := management.Read(e.Host.Root, task.Request.ID)
			must(t, err)
			want := "INTERRUPTED"
			if initial == "QUEUED" {
				want = "CANCELLED"
			}
			if got.State != want {
				t.Fatal(got)
			}
		})
	}
}
func TestTaskAuthorityAndPreflightFailClosed(t *testing.T) {
	e := testEngine(t)
	s := Status{Cluster: e.Cluster, Instance: "node-a", Epoch: 1, Control: &control.State{Revision: 2, Epoch: 1, Owner: "node-a", Phase: "ONLINE"}}
	fakeController(t, e, &s, nil)
	if e.taskAuthority(context.Background(), taskRequest(e, "backup-now")) == nil {
		t.Fatal("stale task executed")
	}
	path := filepath.Join(e.Host.Root, "deploy/control/state/preflight.json")
	must(t, local.JSON(path, PreflightReport{Ready: true, Epoch: 1, At: e.stamp()}))
	e.Runner = runFunc(func(context.Context, Command) ([]byte, error) { return nil, errors.New("missing dependency") })
	if _, err := e.Preflight(context.Background(), "", ""); err == nil {
		t.Fatal("preflight unexpectedly passed")
	}
	var report PreflightReport
	must(t, local.ReadJSON(path, &report))
	if report.Ready {
		t.Fatal("old ready report survived failed recheck")
	}
}
func TestNginxRefreshRestoresBothFilesOnFailedValidation(t *testing.T) {
	e := testEngine(t)
	e.Host.NginxDirectory = t.TempDir()
	s := Status{Cluster: e.Cluster, Instance: "node-a", Blocked: true}
	fakeController(t, e, &s, nil)
	bundle := t.TempDir()
	must(t, local.JSON(filepath.Join(bundle, "payload/control/source-local.json"), control.Config{S3Config: "/old/deploy/control/s3.env"}))
	for _, name := range []string{"matrix.conf", "00-matrix-common.conf"} {
		write(t, filepath.Join(bundle, "payload/nginx", name), "new /old/deploy/control")
		write(t, filepath.Join(e.Host.NginxDirectory, name), "original "+name)
	}
	reloaded := false
	e.Runner = runFunc(func(_ context.Context, c Command) ([]byte, error) {
		if c.Name == e.Host.Nginx {
			return nil, errors.New("invalid nginx config")
		}
		if strings.Join(c.Args, " ") == "reload nginx" {
			reloaded = true
			return nil, nil
		}
		t.Fatalf("unexpected command %+v", c)
		return nil, nil
	})
	if e.refreshNginx(context.Background(), bundle) == nil {
		t.Fatal("invalid config accepted")
	}
	for _, name := range []string{"matrix.conf", "00-matrix-common.conf"} {
		b, err := os.ReadFile(filepath.Join(e.Host.NginxDirectory, name))
		must(t, err)
		if string(b) != "original "+name {
			t.Fatal("original lost")
		}
	}
	if !reloaded {
		t.Fatal("rollback was not reloaded")
	}
}
func catalogFixture(t *testing.T) (*Engine, *Status, *memoryObjects, Point) {
	e := testEngine(t)
	s := &Status{Cluster: e.Cluster, Instance: "node-a", Epoch: 1, Serving: true, Control: &control.State{Revision: 1, Owner: "node-a", Epoch: 1, Phase: "ONLINE"}}
	fakeController(t, e, s, nil)
	e.ReleaseDir = runtimeFixture(t, "0.3.0")
	d, err := release.Describe(e.ReleaseDir)
	must(t, err)
	must(t, local.CopyTree(e.ReleaseDir, filepath.Join(e.Host.Root, "agent/cache/releases", d.SHA)))
	pending := t.TempDir()
	bundle, m := bundleFixture(t, pending)
	m.Software = d
	saveBundle(t, bundle, m)
	must(t, payload.Pack(bundle, filepath.Join(pending, "configuration.json")))
	store := &memoryObjects{data: map[string][]byte{}}
	e.Store = store
	p, _, err := e.publish(context.Background(), m, pending, BackupJob{Snapshot: strings.Repeat("a", 64), Repository: Repository{Schema: 1, ID: strings.Repeat("d", 64)}, IndexMatch: "*", Full: true, Verified: true, VerifiedAt: e.stamp()})
	must(t, err)
	return e, s, store, p
}
func TestRetentionProtectsLatestCompletedAndQueuedRestore(t *testing.T) {
	e, s, store, base := catalogFixture(t)
	for i, id := range []string{"b", "c", "d", "e", "f"} {
		p := base
		p.Snapshot = strings.Repeat(id, 64)
		p.Time = e.Now().Add(-time.Duration(i+10) * 24 * time.Hour).Format(time.RFC3339Nano)
		store.data[e.prefix()+"/points/"+p.Snapshot+".json"] = release.JSON(p)
	}
	s.Control.Completed = &control.FinalOperation{Receipt: &control.FinalReceipt{Snapshot: strings.Repeat("e", 64)}}
	task := management.Task{Schema: 1, Request: taskRequest(e, "restore-drill"), State: "RUNNING"}
	task.Request.Parameters.Snapshot = strings.Repeat("f", 64)
	store.data["cluster/fixture/tasks/node-a/job.json"] = release.JSON(task)
	r := taskRequest(e, "storage-plan")
	r.Parameters = management.Parameters{KeepLast: 2, KeepDays: 1}
	result, err := e.RetentionPlan(context.Background(), r)
	must(t, err)
	p := result.(map[string]any)["plan"].(StoragePlan)
	if strings.Join(p.Delete, ",") != strings.Repeat("c", 64)+","+strings.Repeat("d", 64) {
		t.Fatal(p)
	}
	if len(store.data) == 0 {
		t.Fatal("lost catalog")
	}
	// A tombstone closes access before physical forget, including interrupted pruning.
	store.data[e.prefix()+"/retired/"+base.Snapshot+".json"] = []byte("{}")
	if _, _, err = e.readPoint(context.Background(), "", ""); err == nil {
		t.Fatal("retired point readable")
	}
}
func TestCleanupChecksReplacementAndRetainsIdentity(t *testing.T) {
	e := testEngine(t)
	s := Status{Cluster: e.Cluster, Instance: "node-a", Blocked: true, Control: &control.State{Revision: 1, Epoch: 1, Owner: "node-b", Phase: "ONLINE"}}
	fakeController(t, e, &s, nil)
	store := &memoryObjects{data: map[string][]byte{}}
	e.Store = store
	store.data["cluster/fixture/instances/node-b.json"] = release.JSON(map[string]any{"serving": true, "bound_epoch": 1, "reported_at": e.stamp()})
	e.Runner = runFunc(func(_ context.Context, c Command) ([]byte, error) {
		if c.Args[0] == "inspect" {
			return nil, errors.New("missing")
		}
		return nil, nil
	})
	data := filepath.Join(e.Host.Root, "generations/recovery-old/data")
	write(t, data, "old data")
	must(t, e.registerGeneration(generation{Schema: 1, Cluster: e.Cluster, Instance: s.Instance, Root: filepath.Join(e.Host.Root, "generations/recovery-old/rebuilt"), Work: filepath.Join(e.Host.Root, "generations/recovery-old"), Snapshot: strings.Repeat("a", 64), Hash: strings.Repeat("b", 64)}))
	identity := filepath.Join(e.Host.Root, "deploy/control/state/identity.json")
	write(t, identity, "preserve")
	req := taskRequest(e, "cleanup-plan")
	req.Expected.Owner = "node-b"
	res, err := e.CleanupPlan(context.Background(), req)
	must(t, err)
	hash := res.(map[string]any)["plan_sha256"].(string)
	apply := req
	apply.Action = "cleanup-apply"
	apply.Parameters = management.Parameters{Plan: req.ID, PlanHash: hash}
	s.Serving = true
	if _, err = e.CleanupApply(context.Background(), apply); err == nil {
		t.Fatal("cleaned serving instance")
	}
	s.Serving = false
	s.Control.Epoch = 2
	if _, err = e.CleanupApply(context.Background(), apply); err == nil {
		t.Fatal("cleaned after authority changed")
	}
	s.Control.Epoch = 1
	must(t, os.Symlink(identity, filepath.Join(e.Host.Root, "generations/recovery-old/link")))
	if _, err = e.CleanupApply(context.Background(), apply); err == nil {
		t.Fatal("symlink accepted")
	}
	must(t, os.Remove(filepath.Join(e.Host.Root, "generations/recovery-old/link")))
	_, err = e.CleanupApply(context.Background(), apply)
	must(t, err)
	if _, err = os.Stat(data); !os.IsNotExist(err) {
		t.Fatal("planned data retained", err)
	}
	if b, err := os.ReadFile(identity); err != nil || string(b) != "preserve" {
		t.Fatal("identity damaged")
	}
}
func TestUpdaterIsIndependentOfControllerService(t *testing.T) {
	e := testEngine(t)
	unit := e.units(Installed{Directory: "/opt/matrix/releases/0.3.0"})["matrix-tasks.service"]
	if unit == "" || strings.Contains(unit, "Requires=matrix-control.service") {
		t.Fatal("upgrade would terminate itself", unit)
	}
}
func TestSnapshotCapacityRejectsInvalidAndOversizedBackup(t *testing.T) {
	e := testEngine(t)
	e.ReleaseDir = runtimeFixture(t, "0.3.0")
	for _, data := range []string{`{"total_size":0}`, `{"total_size":1152921504606846976}`, `bad`} {
		e.Runner = runFunc(func(context.Context, Command) ([]byte, error) { return []byte(data), nil })
		if _, err := e.snapshotSpace(context.Background(), Repository{}, "id"); err == nil {
			t.Fatal("invalid size passed", data)
		}
	}
}

func TestIndependentBackupPoliciesAndResumedConfiguration(t *testing.T) {
	for _, full := range []bool{false, true} {
		e, _, _, point := catalogFixture(t)
		ctx := context.Background()
		base := backupBase(e.Host.Root, "")
		primary := filepath.Join(base, "pending")
		alternate := filepath.Join(base, "pending-alternate")
		stage := func(path string, job BackupJob) {
			bundle, meta := bundleFixture(t, path)
			meta.Software = point.Software
			saveBundle(t, bundle, meta)
			must(t, payload.Pack(bundle, filepath.Join(path, "configuration.json")))
			must(t, local.JSON(filepath.Join(path, "job.json"), job))
		}
		stage(primary, BackupJob{Schema: 1, Run: "interrupted", Full: !full})
		offline := errors.New("new stage attempted")
		e.Runner = runFunc(func(_ context.Context, c Command) ([]byte, error) {
			if c.Args[0] != "inspect" {
				t.Fatal("expected new checkpoint", c.Args)
			}
			return nil, offline
		})
		if err := e.Backup(ctx, full); !errors.Is(err, offline) {
			t.Fatal("other mode was blocked", err)
		}
		if _, err := os.Stat(filepath.Join(primary, "job.json")); err != nil {
			t.Fatal("lost primary retry", err)
		}
		raw, _, err := e.Store.Get(ctx, point.RepositoryObject)
		must(t, err)
		var repo Repository
		must(t, local.Decode(raw, &repo))
		job := BackupJob{Schema: 1, Run: "staged", Full: full, Repository: repo, Snapshot: strings.Repeat("9", 64), Verified: true, VerifiedAt: e.stamp()}
		_, job.IndexMatch, err = e.Store.Get(ctx, e.prefix()+"/latest.json")
		must(t, err)
		stage(alternate, job)
		packed := e.Now().Add(-time.Hour)
		must(t, os.Chtimes(filepath.Join(alternate, "configuration.json"), packed, packed))
		write(t, filepath.Join(e.Host.Root, "deploy/telegram/docker-compose.yml"), "live compose changed after staging")
		e.Runner = runFunc(func(_ context.Context, c Command) ([]byte, error) {
			if strings.HasSuffix(strings.Join(c.Args, " "), "cat config") {
				return []byte(`{"id":"` + repo.ID + `"}`), nil
			}
			t.Fatal("unexpected subprocess", c.Name)
			return nil, nil
		})
		must(t, e.Backup(ctx, full))
		p, _, err := e.readPoint(ctx, "", "")
		must(t, err)
		if p.Snapshot != job.Snapshot || (p.Verification == "full-restore") != full {
			t.Fatal("published wrong verification policy")
		}
		out, _, err := e.configuration(ctx, p, t.TempDir())
		must(t, err)
		saved, err := os.ReadFile(filepath.Join(out, "payload/telegram/config/docker-compose.yml"))
		must(t, err)
		var success map[string]any
		must(t, local.ReadJSON(filepath.Join(base, "last-success.json"), &success))
		if string(saved) != "bridge compose" || success["resumed"] != true || success["configuration_packed_at"] != packed.UTC().Format(time.RFC3339Nano) || success["data_time"] != p.Time {
			t.Fatal("resumed configuration not reported accurately")
		}
		requireRemoved(t, primary)
		requireRemoved(t, alternate)
		if !full {
			requireRemoved(t, filepath.Join(base, "last-full-verify.json"))
		}
	}
}

func TestLargeRetentionPlanPublishesBoundedTaskAndExactReviewCopy(t *testing.T) {
	e, _, store, base := catalogFixture(t)
	for i := 1; i < 15000; i++ {
		p := base
		p.Snapshot = fmt.Sprintf("%064x", i)
		p.Time = e.Now().Add(-time.Duration(i) * 15 * time.Minute).Format(time.RFC3339)
		store.data[e.prefix()+"/points/"+p.Snapshot+".json"] = release.JSON(p)
	}
	r := taskRequest(e, "storage-plan")
	r.Parameters = management.Parameters{KeepLast: 10, KeepDays: 7}
	result, err := e.RetentionPlan(context.Background(), r)
	must(t, err)
	task := management.Task{Schema: 1, Request: r, State: "SUCCEEDED", Updated: e.stamp(), Result: result}
	if n := len(release.JSON(task)); n > 4096 {
		t.Fatalf("large task: %d bytes", n)
	}
	digest := result.(map[string]any)["plan_sha256"].(string)
	localPlan, err := local.Private(filepath.Join(e.Host.Root, "agent/plans", r.ID+".json"))
	must(t, err)
	review := store.data["cluster/"+e.Cluster+"/storage-plans/"+digest+".json"]
	if len(review) <= 1<<20 || local.Digest(review) != digest || string(review) != string(localPlan) {
		t.Fatal("missing or incomplete review copy")
	}
	var plan StoragePlan
	must(t, local.Decode(review, &plan))
	summary := result.(map[string]any)["plan"].(map[string]any)
	if len(plan.Keep)+len(plan.Delete) != 15000 || summary["keep_count"] != len(plan.Keep) || summary["delete_count"] != len(plan.Delete) {
		t.Fatal("plan totals differ")
	}
}
