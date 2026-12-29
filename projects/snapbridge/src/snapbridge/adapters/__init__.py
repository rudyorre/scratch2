from __future__ import annotations

from snapbridge.adapters.base import (
    AdapterMeta,
    AdapterRunContext,
    ConfigField,
    ConnectionCheckResult,
    DestinationAdapter,
    QuotaExceededError,
    UploadResult,
)
from snapbridge.adapters.google_photos import GooglePhotosAdapter
from snapbridge.adapters.icloud import ICloudPhotosAdapter
from snapbridge.adapters.immich import ImmichAdapter
from snapbridge.adapters.local import LocalFolderAdapter

ADAPTER_REGISTRY: dict[str, type[DestinationAdapter]] = {
    "google_photos": GooglePhotosAdapter,
    "immich": ImmichAdapter,
    "local": LocalFolderAdapter,
    "icloud": ICloudPhotosAdapter,
}


def register_adapter(adapter_cls: type[DestinationAdapter]) -> None:
    """Register a custom DestinationAdapter subclass by its meta.id."""
    ADAPTER_REGISTRY[adapter_cls.meta.id] = adapter_cls


def get_adapter(adapter_id: str) -> DestinationAdapter:
    cls = ADAPTER_REGISTRY.get(adapter_id)
    if cls is None:
        available = ", ".join(sorted(ADAPTER_REGISTRY.keys()))
        raise KeyError(f"Unknown destination adapter '{adapter_id}'. Available: {available}")
    return cls()


def list_adapters_meta() -> list[dict]:
    return [cls.meta.to_dict() for cls in ADAPTER_REGISTRY.values()]


__all__ = [
    "ADAPTER_REGISTRY",
    "AdapterMeta",
    "AdapterRunContext",
    "ConfigField",
    "ConnectionCheckResult",
    "DestinationAdapter",
    "GooglePhotosAdapter",
    "ICloudPhotosAdapter",
    "ImmichAdapter",
    "LocalFolderAdapter",
    "QuotaExceededError",
    "UploadResult",
    "get_adapter",
    "list_adapters_meta",
    "register_adapter",
]
