package main

import "testing"

func TestStartupSecurityGuard(t *testing.T) {
	cases := []struct {
		name           string
		addr           string
		trustProxy     bool
		insecureNoAuth bool
		anyAuth        bool
		wantErr        bool
	}{
		{"loopback no auth ok", "127.0.0.1:8087", false, false, false, false},
		{"localhost no auth ok", "localhost:8087", false, false, false, false},
		{"ipv6 loopback no auth ok", "[::1]:8087", false, false, false, false},
		{"loopback trust-proxy no auth blocked", "127.0.0.1:8087", true, false, false, true},
		{"wildcard bind no auth blocked", "0.0.0.0:8087", false, false, false, true},
		{"empty host bind no auth blocked", ":8087", false, false, false, true},
		{"lan ip no auth blocked", "192.168.1.10:8087", false, false, false, true},
		{"wildcard bind with auth ok", "0.0.0.0:8087", false, false, true, false},
		{"trust-proxy with auth ok", "127.0.0.1:8087", true, false, true, false},
		{"wildcard bind with insecure override ok", "0.0.0.0:8087", true, true, false, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validateStartupSecurity(tc.addr, tc.trustProxy, tc.insecureNoAuth, tc.anyAuth)
			if (err != nil) != tc.wantErr {
				t.Fatalf("validateStartupSecurity(%q, trust=%t, insecure=%t, auth=%t) err=%v, wantErr=%t",
					tc.addr, tc.trustProxy, tc.insecureNoAuth, tc.anyAuth, err, tc.wantErr)
			}
		})
	}
}
