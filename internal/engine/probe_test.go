package engine

import (
	"strings"
	"testing"
)

// Sanitized startup events from v0.2611.0 opening a v0.2610.0 SQLite copy.
const bridgeMigrationLog = `{"level":"info","db_section":"main","from":32,"to":33,"message":"Upgrading database"}
{"level":"info","message":"Starting Matrix connector"}
{"level":"info","db_section":"matrix_state","current_version":11,"latest_known_version":12,"message":"Preparing to update database schema"}
{"level":"info","db_section":"matrix_state","from":11,"to":12,"message":"Upgrading database"}
{"level":"info","message":"Starting HTTP listener"}
{"level":"warn","message":"Request failed, retrying"}`

const bridgeCurrentLog = `{"level":"info","db_section":"main","message":"Database is up to date"}
{"level":"info","message":"Starting Matrix connector"}
{"level":"info","db_section":"matrix_state","message":"Database is up to date"}
{"level":"info","message":"Starting HTTP listener"}`

func TestBridgeStartup(t *testing.T) {
	const pretty = "2026-12-15T00:54:06Z INF Starting Matrix connector\n" +
		"2026-12-15T00:54:06Z INF Database is up to date current_version=12 db_section=matrix_state latest_known_version=12\n" +
		"2026-12-15T00:54:06Z INF Starting HTTP listener address=127.0.0.1:29317\n"
	for _, tc := range []struct {
		name, logs      string
		ready, migrated bool
	}{
		{"current", bridgeCurrentLog, true, false},
		{"migrated", bridgeMigrationLog, true, true},
		{"pretty", pretty, true, false},
		{"colored", strings.Replace(pretty, "Database is up to date current_version=12 db_section=matrix_state", "\x1b[1mUpgrading database\x1b[0m \x1b[36mdb_section=\x1b[0mmatrix_state", 1), true, true},
		{"main-only", strings.Replace(bridgeCurrentLog, "Database is up to date", "Upgrading database", 1), true, true},
		{"wrong-section", strings.ReplaceAll(bridgeMigrationLog, "matrix_state", "main"), false, false},
		{"missing-listener", strings.Replace(bridgeMigrationLog, "Starting HTTP listener", "request failed", 1), false, false},
		{"missing-connector", strings.Replace(bridgeCurrentLog, "Starting Matrix connector", "not started", 1), false, false},
		{"other-log", `{"level":"error","error":"Starting Matrix connector Starting HTTP listener Database is up to date db_section=matrix_state"}`, false, false},
		{"premature", strings.ReplaceAll(bridgeMigrationLog, "Upgrading database", "Preparing to update database schema"), false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			migrated, err := bridgeStartup([]byte(tc.logs))
			if (err == nil) != tc.ready || migrated != tc.migrated {
				t.Fatalf("migrated=%v err=%v", migrated, err)
			}
		})
	}
}
