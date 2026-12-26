# Reminder delivery after a restart

A scan and a delivery have different checkpoints. A restart can resume a
queued item without repeating its scan. If the previous attempt may have
reached its destination, the engine leaves the item for review.

This trace follows [`ReminderEngine.check` in `src/reminder.js`](../src/reminder.js#L150)
at `82b9f2fbfd2b55dcce598e545923943588c78d1d`. A **slot** is the window
identifier passed to the engine. A **scan** calls the injected snapshot
function. An **attempt** calls the injected delivery function. Neither
action implies success.

## The two checkpoints

- [`scanned_slot`](../src/reminder.js#L165) records the last scan committed
  with its items. A repeat in that slot can drain the queue without a scan.
  An existing ID keeps its status on rediscovery.
- [`completed_slot`](../src/reminder.js#L251) records the last finished slot.
  A repeat returns `already-checked` before scanning or attempting delivery.
  [Reviews run first](../src/reminder.js#L151), even for a completed slot.
  Completion can coexist with an item that still needs review.

## A fixed-clock example

These synthetic steps use milliseconds and one new item per scan at most.
The phase columns describe the tracked row **after** the call. Slot A
starts with one historical item. Slot B introduces a new item. Slot C
introduces another item. Each row counts work for that call only.

| Slot and event | Stored status | Effective phase | Scan | Attempt | Result |
| --- | --- | --- | --- | --- | --- |
| A, first successful scan | `baseline` | `baseline` | Yes | No | `baseline`. Both checkpoints are A. |
| A, repeat | `baseline` | `baseline` | No | No | `already-checked` |
| B, temporary source error | A's `baseline` only | `baseline` | Yes | No | The call rejects. Neither checkpoint advances. |
| B, recovery at 1,000. The attempt returns 429 with `retry_after = 12.5` | `pending` | `backed-off` | Yes | Yes | `rate-limited`. Scanned B, completed A. |
| B, restart at 13,499 | `pending` | `backed-off` | No | No | `rate-limited`. The stored deadline survives. |
| B, exactly 13,500 with a valid confirmation | `sent` | `sent` | No | Yes | `complete`. The item was eligible at equality. |
| B, repeat | `sent` | `sent` | No | No | `already-checked` |
| C, delivery function throws | `uncertain` | `uncertain` | Yes | Yes | `needs-review`. Completed C. The outcome is unknown. |
| C, restart and repeat | `uncertain` | `uncertain` | No | No | `already-checked` |
| D, same uncertain ID appears again | `uncertain` | `uncertain` | Yes | No | `needs-review`. Rediscovery does not authorize another attempt. |

[`itemPhase`](../src/reminder.js#L36) derives `backed-off` only when a
pending row has `retry_at > now`. At equality its phase is `pending`.
[`check` handles 429](../src/reminder.js#L214) by adding
`ceil(seconds * 1000)` to the current time. Here the deadline is
`1000 + 12500 = 13500`. The parser falls back to 60 seconds for a missing,
zero or unusable value, then limits the delay to 1 through 86,400 seconds.

A 429 stops that call immediately. On a later call, the
[pending loop](../src/reminder.js#L186) skips a backed-off row and can
attempt later eligible rows. A new slot scans first. If any rows still
wait, the run returns `rate-limited` and leaves the slot open. A separate
request budget can also stop a run early with `pending`.

## What an interruption leaves behind

[`ITEM_TRANSITIONS` and `assertItemTransition`](../src/reminder.js#L6)
define the permitted edges. [`transition`](../src/reminder.js#L104)
also checks that exactly one row had the expected prior status.

| From | Allowed next status | Trigger |
| --- | --- | --- |
| `pending` | `sending` | Persist and sync before attempting delivery. |
| `sending` | `sent` | A successful response includes a valid numeric confirmation ID. |
| `sending` | `pending` | A 429 sets a deadline. A listed definitive rejection requeues and raises an error. |
| `sending` | `uncertain` | The request throws, confirmation is missing or invalid, or a restart finds an interrupted attempt. |
| `uncertain` | `resolved` or `pending` | An explicit review records delivery or authorizes one retry. |
| `baseline`, `sent`, `resolved` | None | These rows are terminal. |

The [constructor](../src/reminder.js#L56) converts leftover `sending`
rows to `uncertain`. A crash after a request but before the confirmation
write cannot establish whether delivery succeeded. A restart does not
automatically replay it. [`applyReviews`](../src/reminder.js#L116)
accepts a decision only for an uncertain row. A retry resets the deadline
and records the decision to prevent a second review retry. If the current
slot was already completed, the requeued row waits for a later slot.

## Evidence and limits

- [`tests/reminder.test.js`, lines 18-30](../tests/reminder.test.js#L18)
  covers the first scan and an initial failure. The [temporary source and
  restart tests](../tests/reminder.test.js#L58) check recovery, a single
  scan for the limited slot, and delivery at 13,500. The additional
  13,499 case above follows the strict inequality in `itemPhase`.
- The [later-window test](../tests/reminder.test.js#L158) covers new and
  queued items. The [ambiguous delivery and crash tests](../tests/reminder.test.js#L204)
  check that uncertain items are not replayed.
- [`tests/state.test.js`, lines 18-35](../tests/state.test.js#L18)
  checks permitted and rejected transitions and the derived phase.
  Its [queue and review cases](../tests/state.test.js#L63) cover progress
  behind a waiting row and the single review retry.

The offline trace used the snapshot and success doubles from
[`tests/helpers.js`](../tests/helpers.js#L53), a fixed clock and a temporary
in-memory storage double. It checked 15 calls and all 36 pairs of stored
statuses. The source describes the actual persistence rules. The trace
did not verify database durability, network behavior or external delivery.
