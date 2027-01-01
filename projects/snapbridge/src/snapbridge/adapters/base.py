from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import asdict, dataclass, field
from typing import Any

from snapbridge.models import ProcessedItem
from snapbridge.state import StateStore


class QuotaExceededError(RuntimeError):
    """Raised when a remote API hits a daily quota; runner pauses cleanly for resume later."""


@dataclass
class ConfigField:
    key: str
    label: str
    field_type: str = "text"  # text | password | select | path | boolean | oauth_google
    required: bool = False
    default: Any = ""
    placeholder: str = ""
    help_text: str = ""
    options: list[dict[str, str]] = field(default_factory=list)


@dataclass
class AdapterMeta:
    id: str
    name: str
    tagline: str
    supports_albums: bool
    batch_size: int
    fields: list[ConfigField]
    setup_steps: list[str]

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class ConnectionCheckResult:
    ok: bool
    message: str
    details: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class UploadResult:
    item_key: str
    status: str  # done | skipped | failed
    remote_id: str | None = None
    remote_url: str | None = None
    error: str | None = None


@dataclass
class AdapterRunContext:
    config: dict[str, Any]
    album_name: str | None = None
    album_id: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)


class DestinationAdapter(ABC):
    """Pluggable destination interface for exporting processed Snapchat Memories."""

    meta: AdapterMeta

    def validate_config(self, config: dict[str, Any], store: StateStore) -> list[str]:
        errors: list[str] = []
        for f in self.meta.fields:
            if f.required and not config.get(f.key):
                errors.append(f"{f.label} is required.")
        return errors

    @abstractmethod
    def test_connection(self, config: dict[str, Any], store: StateStore) -> ConnectionCheckResult:
        """Verify credentials / destination path before starting a full migration."""

    def prepare_run(
        self,
        config: dict[str, Any],
        store: StateStore,
        album_name: str | None = None,
    ) -> AdapterRunContext:
        return AdapterRunContext(config=config, album_name=album_name)

    @abstractmethod
    def upload_batch(
        self,
        items: list[ProcessedItem],
        ctx: AdapterRunContext,
        store: StateStore,
    ) -> list[UploadResult]:
        """Upload/export one batch of processed items and return per-item results."""
