package crawler

import (
	"net/url"
	"reflect"
	"testing"
)

func TestExtractLinks(t *testing.T) {
	tests := []struct {
		name     string
		htmlBody string
		expected []string
	}{
		{
			name:     "Empty HTML",
			htmlBody: "",
			expected: nil,
		},
		{
			name:     "No Links",
			htmlBody: "<html><body><p>Hello World</p></body></html>",
			expected: nil,
		},
		{
			name:     "Single Link",
			htmlBody: `<html><body><a href="https://example.com">Example</a></body></html>`,
			expected: []string{"https://example.com"},
		},
		{
			name: "Multiple Links",
			htmlBody: `<html><body>
                <a href="https://example.com">Example</a>
                <p>Some text</p>
                <a href="https://google.com">Google</a>
            </body></html>`,
			expected: []string{"https://example.com", "https://google.com"},
		},
		{
			name:     "Link Without Href",
			htmlBody: `<html><body><a>No href attribute</a></body></html>`,
			expected: nil,
		},
		{
			name:     "Empty Href",
			htmlBody: `<html><body><a href="">Empty href</a></body></html>`,
			expected: []string{""},
		},
		{
			name: "Relative Links",
			htmlBody: `<html><body>
                <a href="/about">About</a>
                <a href="products.html">Products</a>
            </body></html>`,
			expected: []string{"/about", "products.html"},
		},
		{
			name: "Links with Attributes",
			htmlBody: `<html><body>
                <a href="https://example.com" class="link" target="_blank">Example</a>
                <a id="home" href="https://home.com">Home</a>
            </body></html>`,
			expected: []string{"https://example.com", "https://home.com"},
		},
		{
			name: "Malformed HTML",
			htmlBody: `<html><body>
                <a href="https://example.com">Example</a>
                <a href="https://broken.com">Broken link
                <div>Some content</div>
            </body></html>`,
			expected: []string{"https://example.com", "https://broken.com"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			result, _ := extractLinksAndTitle(tt.htmlBody)

			if !reflect.DeepEqual(result, tt.expected) {
				t.Errorf("extractLinks() = %v, want %v", result, tt.expected)
			}
		})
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
