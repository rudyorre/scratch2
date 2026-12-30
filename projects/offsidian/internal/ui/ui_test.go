package ui

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestHandlerSPAAndAPI404(t *testing.T) {
	h := Handler()

	// Root serves index.html.
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/", nil))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("GET / = %d %q", rr.Code, rr.Header().Get("Content-Type"))
	}

	// Non-API unknown route falls back to index.html.
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/notes/README.md", nil))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), "<html") {
		t.Fatalf("SPA fallback failed: %d", rr.Code)
	}

	// .gitkeep is never served.
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/.gitkeep", nil))
	if rr.Code != http.StatusNotFound {
		t.Fatalf("GET /.gitkeep = %d, want 404", rr.Code)
	}

	// Unknown /api/* route returns JSON 404.
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/api/missing", nil))
	if rr.Code != http.StatusNotFound || !strings.Contains(rr.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("GET /api/missing = %d %q", rr.Code, rr.Header().Get("Content-Type"))
	}
}
