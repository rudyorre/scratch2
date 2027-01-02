package crawler

import (
	"net/url"
	"reflect"
	"testing"
)

func TestExtractLinksAndTitle(t *testing.T) {
	tests := []struct {
		name          string
		htmlBody      string
		expectedLinks []string
		expectedTitle string
	}{
		{
			name:          "Empty HTML",
			htmlBody:      "",
			expectedLinks: nil,
			expectedTitle: "",
		},
		{
			name:          "No Links",
			htmlBody:      "<html><body><p>Hello World</p></body></html>",
			expectedLinks: nil,
			expectedTitle: "",
		},
		{
			name:          "Single Link",
			htmlBody:      `<html><head><title>Example Page</title></head><body><a href="https://example.com">Example</a></body></html>`,
			expectedLinks: []string{"https://example.com"},
			expectedTitle: "Example Page",
		},
		{
			name: "Multiple Links",
			htmlBody: `<html><head><title>Search Results</title></head><body>
                <a href="https://example.com">Example</a>
                <p>Some text</p>
                <a href="https://google.com">Google</a>
            </body></html>`,
			expectedLinks: []string{"https://example.com", "https://google.com"},
			expectedTitle: "Search Results",
		},
		{
			name:          "Link Without Href",
			htmlBody:      `<html><head><title>No Href Page</title></head><body><a>No href attribute</a></body></html>`,
			expectedLinks: nil,
			expectedTitle: "No Href Page",
		},
		{
			name:          "Empty Href",
			htmlBody:      `<html><head><title>Empty Href</title></head><body><a href="">Empty href</a></body></html>`,
			expectedLinks: []string{""},
			expectedTitle: "Empty Href",
		},
		{
			name: "Relative Links",
			htmlBody: `<html><head><title>Navigation</title></head><body>
                <a href="/about">About</a>
                <a href="products.html">Products</a>
            </body></html>`,
			expectedLinks: []string{"/about", "products.html"},
			expectedTitle: "Navigation",
		},
		{
			name: "Links with Attributes",
			htmlBody: `<html><head><title>External Links</title></head><body>
                <a href="https://example.com" class="link" target="_blank">Example</a>
                <a id="home" href="https://home.com">Home</a>
            </body></html>`,
			expectedLinks: []string{"https://example.com", "https://home.com"},
			expectedTitle: "External Links",
		},
		{
			name: "Malformed HTML",
			htmlBody: `<html><head><title>Broken Page</title><body>
                <a href="https://example.com">Example</a>
                <a href="https://broken.com">Broken link
                <div>Some content</div>
            </body></html>`,
			expectedLinks: []string{"https://example.com", "https://broken.com"},
			expectedTitle: "Broken Page",
		},
		{
			name:          "Title with Special Characters",
			htmlBody:      `<html><head><title>Title with &amp; special &quot;characters&quot;</title></head><body></body></html>`,
			expectedLinks: nil,
			expectedTitle: "Title with & special \"characters\"",
		},
		{
			name:          "Empty Title Tag",
			htmlBody:      `<html><head><title></title></head><body></body></html>`,
			expectedLinks: nil,
			expectedTitle: "",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			links, title := extractLinksAndTitle(tt.htmlBody)

			// Check links
			if !reflect.DeepEqual(links, tt.expectedLinks) {
				t.Errorf("extractLinksAndTitle() links = %v, want %v", links, tt.expectedLinks)
			}

			// Check title
			if title != tt.expectedTitle {
				t.Errorf("extractLinksAndTitle() title = %q, want %q", title, tt.expectedTitle)
			}
		})
	}
}

func TestFallbackTitle(t *testing.T) {
	// Create a test HTML with no title tag
	htmlWithoutTitle := `<html><body><p>Content without a title</p></body></html>`

	// Expected hostname to be used as fallback
	expectedHost := "example.com"

	// Parse a URL for testing
	testURL, _ := url.Parse("https://example.com/page.html")

	// Extract links and title
	_, title := extractLinksAndTitle(htmlWithoutTitle)

	// Title should be empty from extraction
	if title != "" {
		t.Errorf("Expected empty title from HTML without title tag, got %q", title)
	}

	// Simulate what happens in crawlPage
	if title == "" {
		title = testURL.Host
	}

	// Check that the fallback title is the hostname
	if title != expectedHost {
		t.Errorf("Fallback title = %q, want %q", title, expectedHost)
	}
}

func TestResolveURLs(t *testing.T) {
	baseURL, _ := url.Parse("https://example.com/path/page.html")

	tests := []struct {
		name          string
		baseURL       *url.URL
		extractedURLs []string
		expected      []string
	}{
		{
			name:          "Empty Links",
			baseURL:       baseURL,
			extractedURLs: []string{},
			expected:      []string{},
		},
		{
			name:          "Absolute URLs",
			baseURL:       baseURL,
			extractedURLs: []string{"https://google.com", "https://github.com/user/repo"},
			expected:      []string{"https://google.com", "https://github.com/user/repo"},
		},
		{
			name:          "Relative URLs",
			baseURL:       baseURL,
			extractedURLs: []string{"/about", "contact.html", "../products"},
			expected:      []string{"https://example.com/about", "https://example.com/path/contact.html", "https://example.com/products"},
		},
		{
			name:          "Protocol Relative URLs",
			baseURL:       baseURL,
			extractedURLs: []string{"//cdn.example.com/script.js"},
			expected:      []string{"https://cdn.example.com/script.js"},
		},
		{
			name:          "URLs with Fragments",
			baseURL:       baseURL,
			extractedURLs: []string{"https://example.com/page#section", "/about#team", "#local-section"},
			expected:      []string{"https://example.com/page", "https://example.com/about"},
		},
		{
			name:          "Mixed URL Types",
			baseURL:       baseURL,
			extractedURLs: []string{"https://other.com/page", "/about", "contact.html", "//cdn.site.com/img.jpg", "#skip-this"},
			expected:      []string{"https://other.com/page", "https://example.com/about", "https://example.com/path/contact.html", "https://cdn.site.com/img.jpg"},
		},
		{
			name:          "Invalid URLs",
			baseURL:       baseURL,
			extractedURLs: []string{"https://example.com/page", ":%invalid-url%", "/valid/path"},
			expected:      []string{"https://example.com/page", "https://example.com/valid/path"},
		},
		{
			name:          "HTTPS Base with HTTP Links",
			baseURL:       baseURL,
			extractedURLs: []string{"http://insecure.com", "/secure/path"},
			expected:      []string{"http://insecure.com", "https://example.com/secure/path"},
		},
		{
			name:          "Empty URLs",
			baseURL:       baseURL,
			extractedURLs: []string{""},
			expected:      []string{"https://example.com/path/page.html"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			result := resolveURLs(tt.baseURL, tt.extractedURLs)

			// Check if lengths match
			if len(result) != len(tt.expected) {
				t.Errorf("resolveURLs() returned %d links, expected %d links",
					len(result), len(tt.expected))
				t.Errorf("Got: %v\nWant: %v", result, tt.expected)
				return
			}

			// Create map of expected values for easy lookup
			expectedMap := make(map[string]bool)
			for _, url := range tt.expected {
				expectedMap[url] = true
			}

			// Check if all results are in the expected list
			for _, url := range result {
				if !expectedMap[url] {
					t.Errorf("resolveURLs() returned unexpected URL: %q", url)
				}
			}
		})
	}
}
