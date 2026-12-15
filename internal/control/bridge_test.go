package control

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/xiao0yy/cf-worker-matrix-admin/internal/management"
)

func bridgeFixture(t *testing.T) (*Controller, *finalAuthority, *finalDocker, ImagePlan) {
	t.Helper()
	c, store, d := finalFixture(t)
	id := func(x string) string { return "sha256:" + strings.Repeat(x, 64) }
	c.cfg.Services = []Service{{Name: "tuwunel", Image: id("1"), DataPath: "/matrix"}, {Name: "telegram-bridge", Image: id("2"), DataPath: "/telegram", MountPath: "/data"}}
	req := management.Request{ID: "job-one", Action: "upgrade-bridge", Target: "a", Cluster: "test", Created: c.now().UTC().Format(time.RFC3339),
		Expected:   management.Expected{Revision: 4, Epoch: 2, Phase: "ONLINE", Owner: "a"},
		Parameters: management.Parameters{Version: "v0.2611.0", ImageDigest: id("3"), CurrentImage: id("2")}}
	plan := ImagePlan{Request: req, Snapshot: strings.Repeat("4", 64), ImageID: id("5"), Original: strings.Repeat("6", 64), Updated: strings.Repeat("7", 64)}
	saveBridge(t, c, plan)
	return c, store, d, plan
}
func saveBridge(t *testing.T, c *Controller, p ImagePlan) {
	t.Helper()
	if err := atomicJSON(filepath.Join(c.cfg.StateDir, "bridge", p.Request.ID+".json"), p); err != nil {
		t.Fatal(err)
	}
}
func transitionBridge(c *Controller, step string) error {
	return c.imageAction(context.Background(), "/bridge-"+step, "job-one", "a", 2)
}
func TestBridgeUpgradeReservesOwnerAndBindsStoppedImageOnly(t *testing.T) {
	for _, manual := range []bool{false, true} {
		c, store, d, p := bridgeFixture(t)
		// A restored deployment overrides the original service paths.
		c.journal.Services = append([]Service(nil), c.cfg.Services...)
		c.journal.Services[1].DataPath = "/generation/telegram"
		if err := transitionBridge(c, "begin"); err != nil {
			t.Fatal(err)
		}
		if !ImageMaintenance(store.state, p.Request) || gateCode(c) != 403 || !c.journal.Blocked {
			t.Fatal("writers not fenced")
		}
		if c.resume(context.Background(), "a", 2) == nil || transitionBridge(c, "finish") == nil {
			t.Fatal("released before stop proof")
		}
		p.Stopped = true
		saveBridge(t, c, p)
		d.running["tuwunel"] = true
		if transitionBridge(c, "finish") == nil {
			t.Fatal("running writer accepted")
		}
		d.running["tuwunel"] = false
		if manual {
			if err := c.fence("operator stop"); err != nil {
				t.Fatal(err)
			}
		}
		if err := transitionBridge(c, "finish"); err != nil {
			t.Fatal(err)
		}
		if gateCode(c) != 403 || store.state.Owner != "a" || store.state.Epoch != 2 || store.state.Revision != 6 || store.state.Phase != "ONLINE" {
			t.Fatal("bad grant or premature admission")
		}
		j, err := readJournal(c.cfg)
		if err != nil || j.Blocked != manual || j.Services[1].Image != p.ImageID || j.Services[1].DataPath != "/generation/telegram" || j.Services[0] != c.cfg.Services[0] {
			t.Fatal("invalid durable binding", j, err)
		}
		if !manual {
			c.runServices()
			if gateCode(c) != 204 {
				t.Fatal("owner did not restart")
			}
		}
		if transitionBridge(c, "begin") == nil || transitionBridge(c, "finish") == nil {
			t.Fatal("replayed a completed transition")
		}
	}
}
func TestBridgeRejectsUnrelatedAuthorityAndLostCommitRemainsFenced(t *testing.T) {
	for _, scenario := range []string{"stale", "different-owner", "wrong-operation", "lost-ack"} {
		t.Run(scenario, func(t *testing.T) {
			c, store, _, p := bridgeFixture(t)
			if scenario == "stale" {
				store.state.Revision++
				if transitionBridge(c, "begin") == nil || store.writes != 0 {
					t.Fatal("stale approval accepted")
				}
				return
			}
			if err := transitionBridge(c, "begin"); err != nil {
				t.Fatal(err)
			}
			p.Stopped = true
			saveBridge(t, c, p)
			switch scenario {
			case "different-owner":
				store.state.Owner = "b"
			case "wrong-operation":
				store.state.Operation = json.RawMessage(`{"mode":"maintenance","id":"job-one"}`)
			case "lost-ack":
				store.loseNext = true
			}
			if transitionBridge(c, "finish") == nil {
				t.Fatal("unexpected success")
			}
			c.observe(store.state, nil)
			if !c.journal.Blocked || gateCode(c) != 403 {
				t.Fatal("owner resumed without a confirmed commit")
			}
			if scenario != "lost-ack" && store.writes != 1 {
				t.Fatal("overwrote unrelated authority")
			}
		})
	}
}

func TestTuwunelBindsOnlyTheReviewedServiceAndOperation(t *testing.T) {
	for _, manual := range []bool{false, true} {
		c, store, d, p := bridgeFixture(t)
		c.cfg.Services[0].MountPath = "/var/lib/tuwunel"
		p.Request.Action = "upgrade-tuwunel"
		p.Request.Parameters.CurrentImage = c.cfg.Services[0].Image
		p.Request.Parameters.Version = "v2.1.1"
		save := func() {
			t.Helper()
			if err := atomicJSON(filepath.Join(c.cfg.StateDir, "tuwunel", p.Request.ID+".json"), p); err != nil {
				t.Fatal(err)
			}
		}
		transition := func(step string) error {
			return c.imageAction(context.Background(), "/tuwunel-"+step, p.Request.ID, "a", 2)
		}
		if transition("begin") == nil {
			t.Fatal("accepted the bridge plan")
		}
		save()
		if err := transition("begin"); err != nil {
			t.Fatal(err)
		}
		var op FinalOperation
		if json.Unmarshal(store.state.Operation, &op) != nil || op.Mode != "tuwunel-upgrade" || gateCode(c) != 403 {
			t.Fatal("missing maintenance guard")
		}
		if transition("finish") == nil {
			t.Fatal("missing stop proof accepted")
		}
		p.Stopped = true
		save()
		other := p
		other.Request.Action = "upgrade-bridge"
		other.Request.Parameters.CurrentImage = c.cfg.Services[1].Image
		saveBridge(t, c, other)
		if transitionBridge(c, "finish") == nil {
			t.Fatal("cross-service maintenance release")
		}
		d.running["telegram-bridge"] = true
		if transition("finish") == nil {
			t.Fatal("bridge still running")
		}
		d.running["telegram-bridge"] = false
		if manual {
			if err := c.fence("operator stop"); err != nil {
				t.Fatal(err)
			}
		}
		if err := transition("finish"); err != nil {
			t.Fatal(err)
		}
		j, err := readJournal(c.cfg)
		if err != nil || j.Blocked != manual || j.Services[0].Image != p.ImageID || j.Services[1] != c.cfg.Services[1] || j.Services[0].DataPath != "/matrix" || store.state.Epoch != 2 || store.state.Owner != "a" || store.state.Phase != "ONLINE" {
			t.Fatal(j, store.state, err)
		}
	}
}
