.PHONY: build build-web build-go test test-go test-web clean

build: build-web build-go

build-web:
	npm --prefix web ci 2>/dev/null || npm --prefix web install
	npm --prefix web run build

build-go:
	CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/offsidian ./cmd/offsidian

test: test-go test-web

test-go:
	@if command -v gcc >/dev/null 2>&1; then \
		go test -race -count=1 ./...; \
	else \
		go test -count=1 ./...; \
	fi

test-web:
	npm --prefix web run typecheck
	npm --prefix web test

clean:
	rm -rf bin/ offsidian internal/ui/dist/* web/dist/
