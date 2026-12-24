# Changelog

What changes in TableSkim for Visual Studio Code from release to release.
Its version is TableSkim's; the changes of TableSkim itself (formats,
statistics, charts, SQL) are in its
[release notes](https://github.com/informationsea/tableskim/releases).

## v0.4.0

- A file whose name holds `$&`, `$'` or `$$` no longer garbles the page.
- Once the engine has stopped, or cannot start, what the page asks for
  fails at once instead of waiting forever.
- DuckDB, Parquet and JSON files are read with DuckDB 2.0, which also opens
  databases written by DuckDB 2.0. In SQL, a lambda is now written
  `lambda x: x + 1`, `//` and `%` by zero are errors, and `~` matches
  anywhere in the text.
- Copying is limited to 5,000,000 cells at a time.

## v0.3.5

- Opens OpenDocument spreadsheets (`.ods`), by default like Excel
  workbooks.
- **Code** in the toolbar, and **Code…** in the chart dialogs, show R
  (tidyverse) or Python (polars + plotnine, or pandas + matplotlib) code
  that reads the file and repeats the view's filter and the chart or
  Group By, to copy or save.

## v0.3.4

The first release, as a preview.

- Opens CSV, TSV and VCF files (also compressed with gzip, bzip2, xz or
  zstd), Excel workbooks, Parquet and JSON / NDJSON files and DuckDB and
  SQLite databases as tables in a read-only editor. Parquet, Excel, DuckDB
  and SQLite files open in it by default; the others with **Open in
  TableSkim** or **Reopen Editor With…**.
- Sorting, filters, search, statistics, histograms (stacked by another
  column too), scatter plots, Group By, SQL, exports and conversion to
  Parquet or DuckDB, as in TableSkim's web app.
- Chart group filters preserve exact cell text, including leading zeros
  and case, so the rows kept match the group's count.
- Exports and chart images are saved where you choose; the file viewed is
  never written.
- Asks whether to read the file again when it changes on disk;
  **TableSkim: Reload File** reads it again at any time, and so does
  **Reload** if the engine stops.
- Follows the color theme, and works with Remote Development and in
  Restricted Mode.
