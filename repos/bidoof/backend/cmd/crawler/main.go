package main

import (
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/rudyorre/bidoof/backend/pkg/crawler"
)

func main() {
	// Parse command line flags
	maxDepth := flag.Int("depth", 2, "Maximum crawl depth")
	rateLimitMs := flag.Int("rate", 1000, "Rate limit in milliseconds between requests")
	robotsEnabled := flag.Bool("robots", true, "Enable robots.txt compliance")
	userAgent := flag.String("agent", "BidoofBot/1.0", "User-Agent string")
	verbose := flag.Int("v", 1, "Verbosity level: 0=errors only, 1=basic, 2=detailed, 3=debug")
	// outputFile := flag.String("output", "crawl_results.json", "Output file path")
	flag.Parse()

	// Get seed URLs from command line arguments
	seedURLs := flag.Args()
	if len(seedURLs) == 0 {
		fmt.Println("No seed URLs provided. Example usage: go run main.go -depth=2 -rate=1000 https://example.com")
		os.Exit(1)
	}

	// Create a new crawler
	c := crawler.NewCrawler(
		*maxDepth,
		time.Duration(*rateLimitMs)*time.Millisecond,
		*robotsEnabled,
		*userAgent,
		*verbose,
	)

	// Create a channel for results
	resultChan := make(chan crawler.Page)

	// Start the crawler in a goroutine
	go func() {
		if err := c.Crawl(seedURLs, resultChan); err != nil {
			fmt.Printf("Error starting crawler: %v\n", err)
		}
	}()

	// for page := range resultChan {
	// 	fmt.Println(page.Depth, page.URL, len(page.Links))
	// }

	// Collect results
	var results []crawler.Page
	for page := range resultChan {
		// fmt.Printf("Crawled: %s (depth: %d, links: %d)\n", page.URL, page.Depth, len(page.Links))
		results = append(results, page)
	}

	// Write results to output file
	// err := saveResults(results, *outputFile)
	// if err != nil {
	// 	fmt.Printf("Error saving results: %v\n", err)
	// 	os.Exit(1)
	// }

	// fmt.Printf("Crawling complete. Crawled %d pages. Results saved to %s\n", len(results), *outputFile)
}

// func saveResults(pages []crawler.Page, outputPath string) error {
// 	file, err := os.Create(outputPath)
// 	if err != nil {
// 		return err
// 	}
// 	defer file.Close()

// 	encoder := json.NewEncoder(file)
// 	encoder.SetIndent("", "  ")
// 	return encoder.Encode(pages)
// }
