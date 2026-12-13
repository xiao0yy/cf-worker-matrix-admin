package control

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"time"

	"github.com/xiao0yy/cf-worker-matrix-admin/internal/local"
	"github.com/xiao0yy/cf-worker-matrix-admin/internal/management"
)

// BridgePlan is private to the task and controller on this machine. No file
// name, Docker argument or new container ID is accepted over the mailbox.
type BridgePlan struct {
	Request  management.Request `json:"request"`
	Snapshot string             `json:"before_snapshot"`
	OldRef   string             `json:"old_ref"`
	ImageID  string             `json:"new_image_id"`
	Original string             `json:"original_compose_sha256"`
	Updated  string             `json:"updated_compose_sha256"`
	Stopped  bool               `json:"writers_stopped"`
}

func (p BridgePlan) Valid() bool {
	return p.Request.Action == "upgrade-bridge" && p.Request.Validate() == nil &&
		management.ImageDigest(p.ImageID) && p.ImageID != p.Request.Parameters.CurrentImage &&
		local.SHA.MatchString(p.Snapshot) && local.SHA.MatchString(p.Original) &&
		local.SHA.MatchString(p.Updated) && p.Original != p.Updated
}

func BridgeMaintenance(s State, r management.Request) bool {
	var op FinalOperation
	return s.Phase == "MAINTENANCE" && s.Revision == r.Expected.Revision+1 &&
		s.Owner == r.Target && s.Epoch == r.Expected.Epoch && s.ClusterID == r.Cluster &&
		json.Unmarshal(s.Operation, &op) == nil && op.Mode == "bridge-upgrade" &&
		op.Source == r.Target && op.ID == r.ID && op.Epoch == s.Epoch && op.Phase == "MAINTENANCE"
}

// Reserve the same authority used for handovers, then rebind just the bridge.
// No general-purpose service mutation or ownership change is exposed.
func (c *Controller) bridgeAction(ctx context.Context, action, id, instance string, epoch uint64) error {
	c.finalMu.Lock()
	defer c.finalMu.Unlock()
	c.authorityMu.Lock()
	defer c.authorityMu.Unlock()
	if !local.SafeID(id) || instance != c.cfg.Instance || epoch == 0 {
		return errors.New("invalid bridge operation identity")
	}
	var p BridgePlan
	if err := local.ReadJSON(filepath.Join(c.cfg.StateDir, "bridge", id+".json"), &p); err != nil {
		return err
	}
	r := p.Request
	if !p.Valid() || r.ID != id || r.Target != instance || r.Cluster != c.cfg.Cluster || r.Expected.Epoch != epoch {
		return errors.New("bridge upgrade plan does not match this owner")
	}
	s, etag, err := c.store.Read(ctx)
	if err != nil {
		return err
	}
	services := c.services()
	if len(services) != 2 || services[0].Name != "tuwunel" || services[1].Name != "telegram-bridge" || services[1].MountPath != "/data" {
		return errors.New("unexpected service topology")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	j := &c.journal
	if s.Owner != instance || s.Epoch != epoch || j.BoundEpoch != epoch || s.Revision < j.HighRevision || s.Epoch < j.HighEpoch ||
		j.Final != nil || (j.Target != nil && j.Target.Phase != "ONLINE" && j.Target.Phase != "CANCELLED") {
		return errors.New("bridge authority or active generation changed")
	}
	switch action {
	case "/bridge-begin":
		if s.Phase != "ONLINE" || s.Revision != r.Expected.Revision || !c.allowedLocked() ||
			services[1].Image != r.Parameters.CurrentImage || p.Stopped {
			return errors.New("bridge upgrade requires the reviewed serving owner and image")
		}
		s.Phase = "MAINTENANCE"
		s.Operation, _ = json.Marshal(FinalOperation{ID: id, Mode: "bridge-upgrade", Phase: s.Phase, Source: instance, Epoch: epoch, StartedAt: c.now().UTC().Format(time.RFC3339Nano)})
		j.BridgeResume = id
	case "/bridge-finish":
		if !BridgeMaintenance(s, r) || !j.Blocked || !p.Stopped || c.busy ||
			(services[1].Image != r.Parameters.CurrentImage && services[1].Image != p.ImageID) {
			return errors.New("maintenance or stopped writer proof changed; retry the same bridge task")
		}
		services[1].Image = p.ImageID
		// Inspect validates the image ID, data mount and restart policy. A created
		// container must remain stopped until the controller grants admission.
		for _, svc := range services {
			if running, er := c.docker.Inspect(ctx, svc); er != nil || running {
				return errors.New("unexpected container identity or running writer during bridge upgrade")
			}
		}
		j.Services = services
		s.Phase = "ONLINE"
		s.Operation = json.RawMessage("null")
	default:
		return errors.New("unknown bridge transition")
	}
	// A lost PUT response must leave the local controller fenced. Reconcile
	// via a fresh authority read on the next tick, never infer success.
	c.ready, c.deadline = false, time.Time{}
	// Persist the new guard before releasing maintenance. A failed begin CAS
	// must not convert a competing handover into a permanent manual fence.
	if action == "/bridge-finish" {
		if err = c.saveLocked(); err != nil {
			return err
		}
	}
	s.Revision++
	err = c.store.Write(ctx, s, etag)
	if action == "/bridge-begin" && errors.Is(err, errConflict) {
		j.BridgeResume = ""
		return err
	}
	j.Blocked = true
	j.Reason = "Telegram bridge upgrade"
	if err != nil {
		return errors.Join(err, c.saveLocked())
	}
	c.state = &s
	j.HighRevision, j.HighEpoch = s.Revision, s.Epoch
	if action == "/bridge-finish" {
		// A manual fence during the upgrade revokes automatic resume.
		if j.BridgeResume == id {
			j.Blocked = false
			j.Reason = ""
			c.deadline = c.now().Add(time.Duration(c.cfg.StaleSeconds) * time.Second)
		}
		j.BridgeResume = ""
	}
	if err = c.saveLocked(); err != nil {
		j.Blocked = true
		return err
	}
	select {
	case c.wake <- struct{}{}:
	default:
	}
	return nil
}
