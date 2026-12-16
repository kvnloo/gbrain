---
kind: fix
---
chronicle_last_seen now matches source-qualified slugs, source-qualified wikilinks, and exact case-insensitive display names or aliases from readable entity pages in event.who, and chronicle_last_seen and chronicle_day accept optional source_id and all_sources parameters through the standard read-scope policy so local callers can query isolated chat sources while remote callers remain confined to their grants.
