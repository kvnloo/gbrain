**Token counting for chunking runs about 25% faster: ASCII pre-tokens are found by a code-unit scanner and their counts memoized without allocating a substring per lookup.**

### Changed
- `estimateTokens` (and so `chunkText`) splits ASCII text into cl100k pre-tokens with a scanner instead of a sticky regex, and looks pre-token counts up in an open-addressed table probed straight from the text. Counts and chunk boundaries are unchanged; a differential test pins the scanner to the regex at every position.
