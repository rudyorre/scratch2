package vlr

import "testing"

func TestNormalizeMatchURL(t *testing.T) {
	good := []struct {
		in   string
		want string
		id   string
	}{
		{"https://www.vlr.gg/706349/leviat-n-vs-furia-vct-2026-americas-stage-2-w1", "https://www.vlr.gg/706349/leviat-n-vs-furia-vct-2026-americas-stage-2-w1", "706349"},
		{"https://vlr.gg/706350/", "https://www.vlr.gg/706350", "706350"},
	}
	for _, tc := range good {
		u, id, err := NormalizeMatchURL(tc.in)
		if err != nil || u != tc.want || id != tc.id {
			t.Errorf("NormalizeMatchURL(%q) = (%q,%q,%v), want (%q,%q,nil)", tc.in, u, id, err, tc.want, tc.id)
		}
	}

	bad := []string{
		"http://www.vlr.gg/706349/test",
		"https://127.0.0.1/706349/test",
		"https://evil.com/706349/test",
		"https://www.vlr.gg/player/457/nats",
	}
	for _, b := range bad {
		if _, _, err := NormalizeMatchURL(b); err == nil {
			t.Errorf("NormalizeMatchURL(%q) expected error, got nil", b)
		}
	}
}

func TestInferRoleAndPrice(t *testing.T) {
	role, top := InferRoleAndAgents([]agentPct{{agent: "hush", pct: 60}, {agent: "jett", pct: 40}})
	if role != "duelist" || len(top) != 2 {
		t.Errorf("InferRoleAndAgents(hush+jett) = (%q, %v), want (duelist, [hush jett])", role, top)
	}
	p := EstimateVPPrice(1.17, 0.80, "duelist", true)
	if p < 9.0 || p > 12.0 {
		t.Errorf("EstimateVPPrice star duelist = %.1f, expected in [9.0, 12.0]", p)
	}
}
