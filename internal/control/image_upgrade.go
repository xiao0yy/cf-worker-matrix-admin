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

// ImagePlan is private to the task and controller on this machine. No file
// name, Docker argument or new container ID is accepted over the mailbox.
type ImagePlan struct {
	Request  management.Request `json:"request"`
	Snapshot string             `json:"before_snapshot"`
	OldRef   string             `json:"old_ref"`
	ImageID  string             `json:"new_image_id"`
	Original string             `json:"original_compose_sha256"`
	Updated  string             `json:"updated_compose_sha256"`
	Stopped  bool               `json:"writers_stopped"`
}

func (p ImagePlan) Valid() bool {
	_, ok := management.ImageUpgrade(p.Request.Action)
	return ok && p.Request.Validate() == nil &&
		management.ImageDigest(p.ImageID) && p.ImageID != p.Request.Parameters.CurrentImage &&
		local.SHA.MatchString(p.Snapshot) && local.SHA.MatchString(p.Original) &&
		local.SHA.MatchString(p.Updated) && p.Original != p.Updated
}

func ImageMaintenance(s State, r management.Request) bool {
	var op FinalOperation
	target, ok := management.ImageUpgrade(r.Action)
	return ok && s.Phase == "MAINTENANCE" && s.Revision == r.Expected.Revision+1 &&
		s.Owner == r.Target && s.Epoch == r.Expected.Epoch && s.ClusterID == r.Cluster &&
		json.Unmarshal(s.Operation, &op) == nil && op.Mode == target.Key+"-upgrade" &&
		op.Source == r.Target && op.ID == r.ID && op.Epoch == s.Epoch && op.Phase == "MAINTENANCE"
}

// Reserve the same authority used for handovers, then rebind just the approved service.
// No general-purpose service mutation or ownership change is exposed.
func (c *Controller) imageAction(ctx context.Context, action, id, instance string, epoch uint64) error {
	c.finalMu.Lock()
	defer c.finalMu.Unlock()
	c.authorityMu.Lock()
	defer c.authorityMu.Unlock()
	if !local.SafeID(id) || instance != c.cfg.Instance || epoch == 0 {
		return errors.New("invalid image operation identity")
	}
	var key string
	switch action {
	case "/bridge-begin", "/bridge-finish":
		key = "bridge"
	case "/tuwunel-begin", "/tuwunel-finish":
		key = "tuwunel"
	default:
		return errors.New("unknown image transition")
	}
	begin := action == "/"+key+"-begin"
	var p ImagePlan
	if err := local.ReadJSON(filepath.Join(c.cfg.StateDir, key, id+".json"), &p); err != nil {
		return err
	}
	r := p.Request
	target, ok := management.ImageUpgrade(r.Action)
	if !ok || target.Key != key || !p.Valid() || r.ID != id || r.Target != instance || r.Cluster != c.cfg.Cluster || r.Expected.Epoch != epoch {
		return errors.New("image upgrade plan does not match this owner")
	}
	s, etag, err := c.store.Read(ctx)
	if err != nil {
		return err
	}
	services := c.services()
	if len(services) != 2 || services[0].Name != "tuwunel" || services[1].Name != "telegram-bridge" || services[target.Index].MountPath != target.Mount {
		return errors.New("unexpected service topology")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	j := &c.journal
	if s.Owner != instance || s.Epoch != epoch || j.BoundEpoch != epoch || s.Revision < j.HighRevision || s.Epoch < j.HighEpoch ||
		j.Final != nil || (j.Target != nil && j.Target.Phase != "ONLINE" && j.Target.Phase != "CANCELLED") {
		return errors.New("image upgrade authority or active generation changed")
	}
	if begin {
		if s.Phase != "ONLINE" || s.Revision != r.Expected.Revision || !c.allowedLocked() ||
			services[target.Index].Image != r.Parameters.CurrentImage || p.Stopped {
			return errors.New("image upgrade requires the reviewed serving owner and image")
		}
		s.Phase = "MAINTENANCE"
		s.Operation, _ = json.Marshal(FinalOperation{ID: id, Mode: key + "-upgrade", Phase: s.Phase, Source: instance, Epoch: epoch, StartedAt: c.now().UTC().Format(time.RFC3339Nano)})
		j.ImageResume = id
	} else {
		if !ImageMaintenance(s, r) || !j.Blocked || !p.Stopped || c.busy ||
			(services[target.Index].Image != r.Parameters.CurrentImage && services[target.Index].Image != p.ImageID) {
			return errors.New("maintenance or stopped writer proof changed; retry the same image task")
		}
		services[target.Index].Image = p.ImageID
		// Inspect validates the image ID, data mount and restart policy. A created
		// container must remain stopped until the controller grants admission.
		for _, svc := range services {
			if running, er := c.docker.Inspect(ctx, svc); er != nil || running {
				return errors.New("unexpected container identity or running writer during image upgrade")
			}
		}
		j.Services = services
		s.Phase = "ONLINE"
		s.Operation = json.RawMessage("null")
	}
	// A lost PUT response must leave the local controller fenced. Reconcile
	// via a fresh authority read on the next tick, never infer success.
	c.ready, c.deadline = false, time.Time{}
	// Persist the new guard before releasing maintenance. A failed begin CAS
	// must not convert a competing handover into a permanent manual fence.
	if !begin {
		if err = c.saveLocked(); err != nil {
			return err
		}
	}
	s.Revision++
	err = c.store.Write(ctx, s, etag)
	if begin && errors.Is(err, errConflict) {
		j.ImageResume = ""
		return err
	}
	j.Blocked = true
	j.Reason = target.Name + " upgrade"
	if err != nil {
		return errors.Join(err, c.saveLocked())
	}
	c.state = &s
	j.HighRevision, j.HighEpoch = s.Revision, s.Epoch
	if !begin {
		// A manual fence during the upgrade revokes automatic resume.
		if j.ImageResume == id {
			j.Blocked = false
			j.Reason = ""
			c.deadline = c.now().Add(time.Duration(c.cfg.StaleSeconds) * time.Second)
		}
		j.ImageResume = ""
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
