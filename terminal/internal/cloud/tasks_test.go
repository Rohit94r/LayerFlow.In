package cloud

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTaskClientRequestsAndErrors(t *testing.T) {
	var gotPath, gotAuth, gotDevice string
	var gotBody map[string]any
	status, code := 200, ""
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotAuth, gotDevice = r.URL.RequestURI(), r.Header.Get("Authorization"), r.Header.Get("x-lf-device")
		gotBody = nil
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.WriteHeader(status)
		if code != "" {
			_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": code, "message": "m"}})
			return
		}
		_, _ = w.Write([]byte(`{"tasks":[{"id":"t1","title":"T","status":"offered","version":3}],"task":{"id":"t1","status":"accepted","version":4},"duplicate":true,"event":{}}`))
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "lf_live_k")
	ctx := context.Background()

	offers, err := c.ListTaskOffers(ctx, "p 1")
	if err != nil || len(offers) != 1 || offers[0].Version != 3 {
		t.Fatalf("offers = %+v, %v", offers, err)
	}
	if gotPath != "/api/tasks/offers?projectId=p+1" || gotAuth != "Bearer lf_live_k" {
		t.Errorf("path = %q auth = %q", gotPath, gotAuth)
	}

	task, err := c.AcceptTask(ctx, "t1", "dev-9", 3)
	if err != nil || task.Version != 4 {
		t.Fatalf("accept = %+v, %v", task, err)
	}
	if gotDevice != "dev-9" || gotBody["deviceId"] != "dev-9" || gotBody["expectedVersion"] != float64(3) {
		t.Errorf("accept sent device %q body %v", gotDevice, gotBody)
	}

	res, err := c.AppendTaskEvent(ctx, "t1", TaskEventRequest{IdempotencyKey: "k-123456789", DeviceID: "dev-9", Type: "status", Status: "in_progress", ExpectedVersion: 4})
	if err != nil || !res.Duplicate {
		t.Fatalf("append = %+v, %v", res, err)
	}
	if gotBody["status"] != "in_progress" || gotBody["expectedVersion"] != float64(4) || gotBody["idempotencyKey"] != "k-123456789" {
		t.Errorf("event body = %v", gotBody)
	}
	if _, err := c.AppendTaskEvent(ctx, "t1", TaskEventRequest{Type: "x"}); err == nil {
		t.Error("an event without a device id must be refused locally")
	}

	if _, err := c.CancelTask(ctx, "t1", "dev-9", "no longer needed", 0); err != nil {
		t.Fatal(err)
	}
	if _, has := gotBody["expectedVersion"]; has || gotBody["reason"] != "no longer needed" {
		t.Errorf("cancel body = %v", gotBody)
	}

	for _, tc := range []struct {
		status int
		code   string
		want   string
	}{
		{409, "already_accepted", "already accepted"},
		{409, "version_conflict", "changed since"},
		{409, "invalid_transition", "cannot move"},
		{403, "device_not_enrolled", "not enrolled"},
		{403, "wrong_device", "only the device"},
		{409, "task_closed", "already finished"},
	} {
		status, code = tc.status, tc.code
		_, err := c.AcceptTask(ctx, "t1", "dev-9", 3)
		if err == nil || !strings.Contains(err.Error(), tc.want) || TaskErrorCode(err) != tc.code {
			t.Errorf("%s: err = %v (code %q)", tc.code, err, TaskErrorCode(err))
		}
	}
	status, code = 404, ""
	if _, _, err := c.GetTask(ctx, "nope"); TaskErrorCode(err) != "not_found" {
		t.Errorf("404 → %v", err)
	}
	status, code = 401, ""
	if _, err := c.ListTaskOffers(ctx, ""); err == nil || !strings.Contains(err.Error(), ErrInvalidKey.Error()) {
		t.Errorf("401 → %v", err)
	}
}
