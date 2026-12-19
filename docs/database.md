# The database

AirScribe keeps everything but the audio in one SQLite file, `airscribe.sqlite` in `dataDir` (`/var/lib/airscribe`
in the package): radios, transmissions and their transcripts, packets, findings, roads and places, accounts and
settings. The audio is under `clips/` beside it.

## How it's opened

In write-ahead mode (WAL), so reading a page doesn't wait for a transmission being saved, and a save doesn't wait for
the whole file to reach the disk; with a 64 MB cache, and up to 5 seconds' wait for a lock. While AirScribe runs,
recent changes are in `airscribe.sqlite-wal` beside the file: copy the three files together (`airscribe.sqlite`,
`-wal`, `-shm`), or stop AirScribe first, which folds the log back in. The updater copies all three.

Once an hour, and when it stops, AirScribe lets SQLite refresh the statistics its query planner uses
(`PRAGMA optimize`).

## Upgrades

A new version upgrades the database in place as it opens: new tables and columns are added. A clean-up that has to
read a whole table runs once, and `PRAGMA user_version` records the last one done, so later starts don't read it
again.

## Admin → Storage

The audio's size is counted in the background, at most every ten minutes, and each deletion is taken off it at once:
counting every clip while the page waits would hold up the server on a slow disk. Until the first count is done,
the page shows "Audio: counting".

## Slow queries

AirScribe reads and writes the database on its one thread, so a slow query holds up everything else: pages, the
radios, `/healthz`. Two kinds of line in its log (`journalctl -u airscribe`) say when that happens:

```
[db] slow, 1834 ms: SELECT count(*) AS n FROM findings WHERE status != 'copy'
[server] stalled for 2.1 s: nothing was answered meanwhile
```

A `[db]` line is any statement that took 250 ms or more, with its SQL. A `[server]` line is a stretch of a second or
more when nothing was answered; a `[db]` line just before it usually names the cause. A proxy in front of AirScribe
gives 503s while it's stalled.

## Keeping it quick

What AirScribe keeps grows every day it listens. To keep pages and startups quick:

- **Set a retention period** in Admin → Storage, so old transmissions and their clips are deleted. Findings have
  their own **Keep for** days in Admin → Findings.
- **Put `dataDir` on an SSD.** The database is read a page at a time in no particular order, which spinning disks do
  slowly. On ZFS spinning disks, a dataset of its own with `recordsize=16K` reads far less for each page than the
  default 128K.

## Later

Planned, in this order:

1. **Lists without exact totals.** Each page of the feed counts every matching transmission for its total. Page
   with "more" (fetch one row past the page) instead, and show a total only where it's cheap, capped ("10,000+").
2. **Search with SQLite's full-text index (FTS5)** over transcripts and findings, kept current by triggers, in place of
   `LIKE '%…%'`, which reads every row.
3. **Retention by default** on a new install (90 days of transmissions and clips, say), and the copy of each prompt a
   finding keeps (`sent`) trimmed after a few days: it is most of a finding's size. `PRAGMA auto_vacuum =
   INCREMENTAL` and a nightly `incremental_vacuum`, so deleted rows give their space back.
4. **`hci.log` off by default**, or kept to a size: the Bluetooth capture grows without end while it's on.
5. **Heavy reads off the main thread:** search, statistics, exports, admin reports and backfills in a worker thread
   with its own read-only connection (WAL allows it), so a slow query can't stop the server answering.
6. **A large-data test:** a database of about 500,000 transmissions and 100,000 findings, and a time limit on each
   page's request and on how long the server goes without answering, so slow queries are caught before release.
7. **The Bluetooth dongle opened again when it comes back:** a dongle missing when the sidecar starts leaves it
   refusing every command until AirScribe restarts. It should try the dongle again (at most every 30 s, say) when a
   radio's retry asks.
