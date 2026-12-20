.PHONY: web build test install clean

web:
	npm --prefix web install --no-audit --no-fund
	npm --prefix web run build

build: web
	CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o vfl-americas ./cmd/vfl-americas

test: web
	CGO_ENABLED=0 go vet ./...
	CGO_ENABLED=0 go test -v ./...

install: build
	install -m 0755 vfl-americas $(HOME)/.local/bin/vfl-americas

clean:
	rm -f vfl-americas
	rm -rf internal/ui/dist/*
