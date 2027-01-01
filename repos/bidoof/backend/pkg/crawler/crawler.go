package crawler

import (
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/html"
)

type Crawler struct {
	MaxDepth      int
	RateLimit     time.Duration
	RobotsEnabled bool
	UserAgent     string
	Verbose       int             // 0=errors only, 1=basic info, 2=detailed, 3=debug
	visited       map[string]bool // Track visited URLs
	visitedMutex  sync.RWMutex    // Protect concurrent access to the map
}

type Page struct {
	URL     string
	Body    string
	Title   string
	Links   []string
	Depth   int
	Fetched time.Time
}

func NewCrawler(maxDepth int, rateLimit time.Duration, robotsEnabled bool, userAgent string, verbose int) *Crawler {
	return &Crawler{
		MaxDepth:      maxDepth,
		RateLimit:     rateLimit,
		RobotsEnabled: robotsEnabled,
		UserAgent:     userAgent,
		Verbose:       verbose,
		visited:       make(map[string]bool),
	}
}

func (c *Crawler) Crawl(seedURLs []string, resultChan chan<- Page) error {
	var wg sync.WaitGroup

	for _, seedURL := range seedURLs {
		wg.Add(1)
		go func(seedURL string) {
			defer wg.Done()
			c.crawlPage(seedURL, 0, resultChan)
		}(seedURL)
	}

	wg.Wait()
	close(resultChan)
	return nil
}

func (c *Crawler) crawlPage(rawURL string, depth int, resultChan chan<- Page) {
	// Normalize the URL for consistent checking
	parsedURL, err := url.Parse(rawURL)
	if err != nil {
		c.log(1, "Error parsing URL %s: %v", rawURL, err)
		return
	}
	normalizedURL := parsedURL.String()

	// Check if we've already visited this URL
	c.visitedMutex.RLock()
	if c.visited[normalizedURL] {
		c.visitedMutex.RUnlock()
		c.log(3, "Skipping already visited URL: %s", normalizedURL)
		return // Already crawled
	}
	c.visitedMutex.RUnlock()

	// Mark as visited before crawling to prevent race conditions
	c.visitedMutex.Lock()
	c.visited[normalizedURL] = true
	c.visitedMutex.Unlock()

	resp, err := http.Get(normalizedURL)
	if err != nil {
		c.log(1, "HTTP error for %s: %v", normalizedURL, err)
		return
	}
	if resp.StatusCode != http.StatusOK {
		c.log(2, "Non-OK status code %d for %s", resp.StatusCode, normalizedURL)
		return
	}

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		c.log(2, "Error reading HTML body for %s", normalizedURL)
		return
	}

	links, title := extractLinksAndTitle(string(body))
	if title == "" {
		title = parsedURL.Host // Use hostname as fallback title
	}

	resolvedURLs := resolveURLs(parsedURL, links)

	resultChan <- Page{
		URL:     parsedURL.String(),
		Body:    string(body),
		Title:   title,
		Links:   resolvedURLs,
		Depth:   depth,
		Fetched: time.Now(),
	}

	if depth < c.MaxDepth {
		var wg sync.WaitGroup
		for _, link := range resolvedURLs {
			wg.Add(1)
			if c.RateLimit > 0 {
				time.Sleep(c.RateLimit)
			}

			// Start a new goroutine to crawl this link
			go func(link string) {
				defer wg.Done()
				c.crawlPage(link, depth+1, resultChan)
			}(link)
		}
		wg.Wait()
	}
}

// extractLinksAndTitle parses an HTML document and extracts all hyperlinks
// found in anchor (<a>) tags and the page title.
//
// The function extracts various types of URLs including:
// - Absolute URLs (e.g., "https://example.com/page")
// - Relative URLs (e.g., "/about", "products.html")
// - Fragment identifiers (e.g., "#section1")
// - Protocol-relative URLs (e.g., "//cdn.example.com/script.js")
//
// The extracted URLs are returned as-is without normalization or validation.
// Empty href attributes are included in the results.
//
// Parameters:
//   - body: A string containing HTML content to parse
//
// Returns:
//   - A slice of strings containing all href values found in the document.
//     Returns an empty slice if no links are found or if the input is empty.
//   - HTML page title
func extractLinksAndTitle(body string) ([]string, string) {
	var links []string
	var title string
	tokenizer := html.NewTokenizer(strings.NewReader(body))

	for {
		tokenType := tokenizer.Next()

		// End of document
		if tokenType == html.ErrorToken {
			break
		}

		// Look for <a> tags
		if tokenType == html.StartTagToken {
			token := tokenizer.Token()

			// Check if it's an anchor tag
			if token.Data == "a" {
				// Extract the href
				for _, attr := range token.Attr {
					if attr.Key == "href" {
						links = append(links, attr.Val)
						break
					}
				}
			}

			if token.Data == "title" {
				// Next token should be the title text
				if tokenizer.Next() == html.TextToken {
					title = tokenizer.Token().Data
				}
			}
		}
	}

	return links, title
}

// resolveURLs converts a list of raw URLs (absolute, relative, or protocol-relative)
// into a list of absolute URLs by resolving them against a base URL.
//
// The function:
// - Skips fragment-only URLs (e.g., "#section1")
// - Converts relative URLs (e.g., "/about", "products.html") to absolute URLs
// - Converts protocol-relative URLs (e.g., "//example.com") to absolute URLs
// - Removes fragments from all URLs (e.g., "page.html#section" becomes "page.html")
// - Filters out invalid URLs that cannot be parsed
//
// Parameters:
//   - baseURL: The base URL used to resolve relative and protocol-relative URLs
//   - extractedLinks: A slice of URLs extracted from a web page
//
// Returns:
//   - A slice of strings containing normalized absolute URLs.
//     URLs that cannot be resolved or are fragment-only are excluded from the results.
func resolveURLs(baseURL *url.URL, extractedLinks []string) []string {
	var resolvedLinks []string

	for _, link := range extractedLinks {
		// Skip fragment-only URLs
		if strings.HasPrefix(link, "#") {
			continue
		}

		// Parse and resolve the URL
		resolvedURL, err := baseURL.Parse(link)
		if err != nil {
			continue // skip invalid URLs
		}

		// Filter for HTTP/HTTPS protocols only
		if resolvedURL.Scheme != "http" && resolvedURL.Scheme != "https" {
			continue // skip non-HTTP(S) schemes like mailto:, tel:, ftp:, etc.
		}

		// Remove fragments
		resolvedURL.Fragment = ""

		// Add to results
		resolvedLinks = append(resolvedLinks, resolvedURL.String())
	}

	return resolvedLinks
}

// log prints a message if the verbosity level is high enough
func (c *Crawler) log(level int, format string, args ...any) {
	if c.Verbose >= level {
		fmt.Printf(format+"\n", args...)
	}
}
