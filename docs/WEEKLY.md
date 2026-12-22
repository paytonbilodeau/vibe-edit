# Sunday updates

The AI app that ran setup can schedule one update per library at **8 a.m. every Sunday**, local time. It needs a scheduler that can run the local launcher with the same host, model and reasoning effort. Editing stays available if scheduling fails.

## Host setup

Use the absolute launcher returned by setup wherever the examples say `vibe-edit`. Get the current host, model and effort IDs from this session. If the installer returns `needs-session`, run this command with those IDs. The generic `cli` client cannot own a schedule.

```sh
vibe-edit weekly --client HOST --model CURRENT --effort LEVEL --json
```

1. Stop on `skip`. If the session conflicts with the saved `effective` settings, preserve the original and report the conflict. For other blocks or unresolved IDs, follow the fallback below. Use only the host's native scheduler and existing permission. Never add an operating system job, switch settings or send private files.
2. Use the exact stable `id` as the task name if the scheduler assigns an internal ID. In that case read the name back as `id` and use the internal ID only for host operations. Look up the stable `id` across **all** task pages, including paused tasks. Reuse the existing task. Create one only for `find-or-create` after confirming absence. For `read-back`, never create a replacement. If the owning host confirms a pause or removal, run `weekly pause` and stop.
3. Before creating a task, confirm the host can pin the session model and effort, keep Sunday 08:00 through daylight saving changes and read back every field below. For per-thread settings, confirm the saved task is bound to the correct thread and read its effective model and effort. A task that can only chat remotely cannot update a local install. Use the exact `prompt`, local `timeZone` and calendar `rrule` from the plan.

## Verify the host's saved task

Read the tasks again from the scheduler. Pipe a JSON array of **all matching tasks** to the command below. Keep the original session IDs in the flags. Never fill in missing readback fields from the plan, the create request or the current session.

```sh
vibe-edit weekly verify --client HOST --model CURRENT --effort LEVEL --json
```

Send only these fields per task on stdin, up to 16 KiB total. Keep raw records and credentials out of the command, files and logs.

| Field | Value from the scheduler |
| --- | --- |
| `id`, `enabled` | Stable library task ID and a Boolean for whether the task is active |
| `client`, `model`, `effort` | Actual host and effective model and reasoning effort IDs |
| `timeZone`, `rrule` | Local IANA zone and calendar rule. Normalize only an equivalent weekly Sunday rule to `FREQ=WEEKLY;BYDAY=SU;BYHOUR=8;BYMINUTE=0;BYSECOND=0`. Never drop exceptions or substitute a fixed UTC interval. |
| `prompt` | Complete saved prompt, including the literal launcher path |
| `nextAt` | Next run as an ISO timestamp with `Z` or a UTC offset |

There must be exactly one match, and it must be enabled. The CLI recomputes the next Sunday at 08:00 in the computer's local zone and checks every field. Report a schedule only after a fresh successful verification. The CLI relies on the host for a complete, accurate list and never contacts the scheduler itself.

## Fallback

If scheduling is unsupported, run `weekly unsupported --client HOST --json`. For missing permission, incomplete readback, duplicates or a failed check, run `weekly blocked --client HOST --json`. Omit `--client HOST` if the host is unknown. Report that scheduling could not be confirmed here and continue editing. An unidentified or different host leaves the previous owner's receipt intact. A block reported by the owner keeps the saved settings for another readback.

## Missed runs and opting out

`vibe-edit weekly status --json` reads local evidence. The library's `weekly-update.json` holds only the library ID, state, last successful check and any verified selection, slot, zone and verification time.

When `due` is true on the next edit, honor host pauses and removals first. With update permission, run the trusted launcher's `update --apply --json` once without delaying the edit. Report failures and keep the current editor. A successful check covers the latest Sunday slot. A host confirmation alone leaves the slot due.

To opt out, pause the task in the host and run `vibe-edit weekly disable` to stop local reminders and catch-up. After an explicit request, `vibe-edit weekly enable` clears the local opt-out. Reconcile the same host task and verify it again.
