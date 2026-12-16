<!-- behavior-change: chronicle_last_seen_who_and_scope_11821 -->

### Fixed
- `chronicle_last_seen` now matches source-qualified slugs (`<source>:<slug>`), source-qualified wikilinks, and exact case-insensitive titles/aliases of readable entity pages in `event.who`, and `chronicle_last_seen` / `chronicle_day` accept `source_id` and `all_sources` under the standard read-policy boundary (#11821).
