// Package management defines bounded, declarative maintenance tasks. It cannot
// execute commands or change ownership. Both the mailbox and engine use it.
package management

import (
	"errors"
	"fmt"
	"github.com/xiao0yy/cf-worker-matrix-admin/internal/local"
	"github.com/xiao0yy/cf-worker-matrix-admin/internal/release"
	"regexp"
	"strings"
	"time"
)

const Protocol = 1

type Expected struct {
	Revision uint64 `json:"revision"`
	Epoch    uint64 `json:"epoch"`
	Owner    string `json:"owner"`
	Phase    string `json:"phase"`
}

const (
	BridgeRepository  = "ghcr.io/xiao0yy/matrix-telegram"
	TuwunelRepository = "ghcr.io/matrix-construct/tuwunel"
)

// ImageTarget is selected by action. Neither the image repository nor any
// deployment path, Docker argument or service index comes from the client.
type ImageTarget struct {
	Key, Name, Service, Container, Mount, Repository string
	Index                                            int
}

func ImageUpgrade(action string) (ImageTarget, bool) {
	switch action {
	case "upgrade-bridge":
		return ImageTarget{"bridge", "Telegram Bridge", "telegram", "telegram-bridge", "/data", BridgeRepository, 1}, true
	case "upgrade-tuwunel":
		return ImageTarget{"tuwunel", "Tuwunel", "tuwunel", "tuwunel", "/var/lib/tuwunel", TuwunelRepository, 0}, true
	default:
		return ImageTarget{}, false
	}
}

var imageVersion = regexp.MustCompile(`^v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$`)

func StableImageVersion(v string) bool { return imageVersion.MatchString(v) }

func ImageDigest(s string) bool {
	return strings.HasPrefix(s, "sha256:") && local.SHA.MatchString(strings.TrimPrefix(s, "sha256:"))
}

type Parameters struct {
	ImageDigest  string   `json:"image_digest,omitempty"`
	CurrentImage string   `json:"current_image_id,omitempty"`
	Snapshot     string   `json:"snapshot_id,omitempty"`
	PointHash    string   `json:"point_sha256,omitempty"`
	Version      string   `json:"version,omitempty"`
	ManifestHash string   `json:"manifest_sha256,omitempty"`
	Plan         string   `json:"plan_id,omitempty"`
	PlanHash     string   `json:"plan_sha256,omitempty"`
	KeepLast     int      `json:"keep_last,omitempty"`
	KeepDays     int      `json:"keep_days,omitempty"`
	Full         bool     `json:"full,omitempty"`
	Isolated     []string `json:"isolated_instances,omitempty"`
	Isolation    string   `json:"isolation_method,omitempty"`
	Note         string   `json:"note,omitempty"`
	AcceptLoss   bool     `json:"accept_data_loss,omitempty"`
	Task         string   `json:"task_id,omitempty"`
	Operation    string   `json:"operation_id,omitempty"`
}
type Request struct {
	ID         string     `json:"id"`
	Cluster    string     `json:"cluster_id"`
	Target     string     `json:"target"`
	Action     string     `json:"action"`
	Expected   Expected   `json:"expected"`
	Parameters Parameters `json:"parameters"`
	Created    string     `json:"created_at"`
}
type Task struct {
	Schema   int     `json:"schema"`
	Request  Request `json:"request"`
	State    string  `json:"state"`
	Stage    string  `json:"stage"`
	Updated  string  `json:"updated_at"`
	Started  string  `json:"started_at,omitempty"`
	Finished string  `json:"finished_at,omitempty"`
	Attempt  int     `json:"attempt"`
	Error    string  `json:"error,omitempty"`
	Result   any     `json:"result,omitempty"`
}

var Actions = []string{"preflight", "backup-now", "restore-drill", "upgrade-runtime", "upgrade-bridge", "upgrade-tuwunel", "refresh-config", "storage-plan", "storage-apply", "cleanup-plan", "cleanup-apply", "health-check", "confirm-delivery", "maintenance-recover", "force-takeover", "rollback-handover", "resume-owner"}

func IsTask(s string) bool {
	for _, a := range Actions {
		if a == s {
			return true
		}
	}
	return false
}
func IsAction(s string) bool {
	return IsTask(s) || s == "task-cancel" || s == "task-retry" || s == "handover-pause" || s == "handover-continue"
}
func Terminal(s string) bool {
	return s == "SUCCEEDED" || s == "FAILED" || s == "CANCELLED" || s == "INTERRUPTED"
}
func (r Request) Validate() error {
	if !local.SafeID(r.ID) || strings.Contains(r.ID, ".") || !local.SafeID(r.Cluster) || !local.SafeID(r.Target) || !IsAction(r.Action) || r.Expected.Epoch == 0 || r.Expected.Revision == 0 {
		return errors.New("invalid management task identity")
	}
	if _, err := time.Parse(time.RFC3339Nano, r.Created); err != nil {
		return errors.New("invalid task timestamp")
	}
	p := r.Parameters
	if (p.Snapshot == "") != (p.PointHash == "") || p.Snapshot != "" && (!local.SHA.MatchString(p.Snapshot) || !local.SHA.MatchString(p.PointHash)) {
		return errors.New("explicit snapshot and point checksum must be paired")
	}
	allowed := Parameters{}
	switch r.Action {
	case "rollback-handover":
		if !local.SafeID(p.Operation) || strings.Contains(p.Operation, ".") || r.Expected.Owner != r.Target {
			return errors.New("rollback requires the exact operation and source owner")
		}
		allowed.Operation = p.Operation
	case "resume-owner":
		if r.Expected.Owner != r.Target || r.Expected.Phase != "ONLINE" {
			return errors.New("resume requires the ONLINE owner")
		}
	case "preflight", "restore-drill", "refresh-config":
		allowed.Snapshot, allowed.PointHash = p.Snapshot, p.PointHash
	case "confirm-delivery":
		if p.Note != "both-directions-received" {
			return errors.New("explicit observation of both directions required")
		}
		allowed.Note = p.Note
	case "backup-now":
		allowed.Full = p.Full
	case "upgrade-bridge", "upgrade-tuwunel":
		if r.Expected.Owner != r.Target || r.Expected.Phase != "ONLINE" || !StableImageVersion(p.Version) || !ImageDigest(p.ImageDigest) || !ImageDigest(p.CurrentImage) {
			return errors.New("image upgrade requires the ONLINE owner, exact release, digest and current image ID")
		}
		allowed.Version, allowed.ImageDigest, allowed.CurrentImage = p.Version, p.ImageDigest, p.CurrentImage
	case "upgrade-runtime":
		if !release.ValidVersion(p.Version) || !local.SHA.MatchString(p.ManifestHash) {
			return errors.New("upgrade requires a fixed version and manifest checksum")
		}
		allowed.Version, allowed.ManifestHash = p.Version, p.ManifestHash
	case "storage-plan":
		if p.KeepLast < 2 || p.KeepLast > 10000 || p.KeepDays < 1 || p.KeepDays > 3650 {
			return errors.New("keep at least two snapshots and 1–3650 days")
		}
		allowed.KeepLast, allowed.KeepDays = p.KeepLast, p.KeepDays
	case "storage-apply", "cleanup-apply":
		if !local.SafeID(p.Plan) || !local.SHA.MatchString(p.PlanHash) {
			return errors.New("apply requires the exact reviewed plan and checksum")
		}
		allowed.Plan, allowed.PlanHash = p.Plan, p.PlanHash
	case "force-takeover":
		if p.Snapshot == "" || !p.AcceptLoss || len(p.Isolated) == 0 || len(p.Isolated) > 16 || (p.Isolation != "powered-off" && p.Isolation != "fully-isolated") || len(strings.TrimSpace(p.Note)) < 3 || len(p.Note) > 500 {
			return errors.New("takeover requires a selected recovery point, external isolation evidence and acknowledged data loss")
		}
		seen := map[string]bool{}
		for _, id := range p.Isolated {
			if !local.SafeID(id) || id == r.Target || seen[id] {
				return errors.New("invalid isolated instance list")
			}
			seen[id] = true
		}
		allowed.Snapshot, allowed.PointHash, allowed.AcceptLoss = p.Snapshot, p.PointHash, p.AcceptLoss
		allowed.Isolated, allowed.Isolation, allowed.Note = p.Isolated, p.Isolation, p.Note
	case "task-cancel", "task-retry":
		if !local.SafeID(p.Task) {
			return errors.New("exact task ID required")
		}
		allowed.Task = p.Task
	case "handover-pause", "handover-continue", "cleanup-plan", "health-check", "maintenance-recover":
	}
	if string(release.JSON(allowed)) != string(release.JSON(p)) {
		return fmt.Errorf("parameters do not apply to %s", r.Action)
	}
	return nil
}
