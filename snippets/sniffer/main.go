package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintf(os.Stderr, "usage: %s <prompt>\n", os.Args[0])
		os.Exit(1)
	}

	prompt := os.Args[1]
	apiKey := os.Getenv("GEMINI_API_KEY")
	if apiKey == "" {
		fmt.Fprintln(os.Stderr, "set GEMINI_API_KEY")
		os.Exit(1)
	}

	reqBody, _ := json.Marshal(map[string]interface{}{
		"model": "gemini-3.6-flash",
		"input": prompt,
	})

	req, err := http.NewRequest(
		"POST",
		"https://generativelanguage.googleapis.com/v1beta/interactions",
		bytes.NewReader(reqBody),
	)
	if err != nil {
		panic(err)
	}

	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-goog-api-key", apiKey)

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		panic(err)
	}

	fmt.Println("status:", resp.Status)
	fmt.Println(string(raw))
}
