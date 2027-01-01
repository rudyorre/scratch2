# Bidoof

[![Go Tests](https://github.com/rudyorre/bidoof/actions/workflows/go-test.yml/badge.svg)](https://github.com/rudyorre/bidoof/actions/workflows/go-test.yml)

Bidoof is a simple search engine using web crawling, indexing, and the PageRank algorithm.

## Components

- **Crawler**: Discovers and fetches web pages
- **Indexer**: Creates an inverted index for keyword search
- **PageRank Calculator**: Calculates PageRank scores for crawled URLs
- **Data Storage**: Stores crawled data, index, and PageRank scores
- **Search API**: Provides search functionality
- **Search Web App**: User interface for search

## Development Status

Currently in Phase 1: Implementing the web crawler.

## Getting Started

```sh
# Run the crawler
go run cmd/crawler/main.go https://example.com
```

## Architecture

The project is organized into multiple packages following idiomatic Go:

- `cmd/crawler`: Command-line interface for the crawler
- `pkg/crawler`: Core crawler functionality
- `pkg/indexer`: Indexing functionality (to be implemented)
- `pkg/pagerank`: PageRank calculation (to be implemented)
- `pkg/storage`: Data storage functionality (to be implemented)
