# DesktopCommanderMCP

Adapted from [wonderwhy-er/DesktopCommanderMCP](https://github.com/wonderwhy-er/DesktopCommanderMCP), version 0.3.6 at the time of review. The upstream MIT notice is in LICENSE.

* [lineEndingHandler.ts](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/src/utils/lineEndingHandler.ts) — Git blob 7df95b4d4. Keep newline detection and normalization, use CRLF as the default in Windows WebView.
* [fuzzySearchCore.ts](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/src/tools/fuzzySearchCore.ts) — Git blob 22a6b5417. Use a bounded in-process distance calculation for short candidates. The score is only a hint for locating text. Replacements always require exact matches.
* The edit count and line-offset semantics follow [edit.ts](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/src/tools/edit.ts) and the upstream reading tools. The session store and Office renderers are MossHub code.

This directory uses no hosted Desktop Commander service, authentication, telemetry or executable.
