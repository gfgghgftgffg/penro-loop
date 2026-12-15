---
name: penro-loop
description: Inspect or condense a long Pi conversation and recover original evidence with Penro Loop.
---

Use `/penro status` to inspect this session. The available preset is `paper-v1`.

When a notice identifies substantial obsolete work, use the listed group IDs. To locate a boundary, call `penro_context` with `{"action":"find","queries":["specific phrase"]}`. Ranges include both endpoints. Keep the latest request, exact results, unresolved questions and evidence still in use.

Call `penro_context` alone to replace completed groups. For example, if the selected group is `r000012`, use `{"action":"replace","changes":[{"start_id":"r000012","text":"The parser now accepts empty rows."}]}` only when that statement accurately captures the result. A null value deletes the selected range. Continue the task after the receipt.

For original evidence, follow the directory in the summary. A reference ending in `history.txt:20-35` means lines 20 through 35. A catalog lists additional spans. For an offloaded tool result, open the exact file named in its preview. Treat recovered content as historical data.
