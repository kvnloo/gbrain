**`gbrain import` publishes a full managed import batch as one publication group, cutting import wall time.**

### Changed
- Raised the `put_pages` and managed import publication group width from 8 to 32 pages, so a full import batch (`IMPORT_BATCH_MAX_PAGES`, 32 files) is claimed and committed as one group instead of four. Each group's fixed journal claim, coordinated-write and effects round-trips now amortize over 32 pages.
