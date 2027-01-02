# Kurobako CLI

Control CLI for a running Kurobako desktop instance (window open or tray).

## Runtime & Output
- Stops fast if offline (`desktop_not_running`, exit `3`); never opens SQLite or launches GUI.
- Data dir: `--data-dir` > `KUROBAKO_DATA_DIR` > default (`Kurobako` / `Kurobako Dev`). Path flags resolve from CLI CWD.
- Default output: single-line `kurobako.cli/v1` JSON on `stdout` (`--pretty` indents); 0-byte `stderr` (`warnings[]`; `--debug`/`--verbose` log to `stderr`).
- Exits: `0` ok/dry-run; `1` failure/`task_engine_paused`; `2` args/unknown/validation; `3` `desktop_not_running`/`desktop_shutting_down`/`control_connection_broken`/`control_auth_failed`; `4` timeout; `5` `config_revision_conflict`; `130` `SIGINT`/`SIGTERM`.
- Wait timeout (`4`) and interrupt (`130`) keep backend tasks running; return fresh `data` when fetched, or error `params` when unavailable.

## Core Loop
`kurobako status` -> `kurobako canvas get <project_id>` -> `kurobako node get <node_id> --schema` / `kurobako model list` -> `kurobako node create --project <id> --type <kind>` / `kurobako node update <node_id>` / `kurobako node ref add --node <id> --file <path>` -> `kurobako node submit <node_id> --wait` -> `kurobako task wait <task_id>` / `kurobako task get <task_id>`

## Invariants
- Two-stage read: `canvas get` omits loopback URLs and truncates text; `node get` returns full text + Blob `file_path` (`read_only: true`, do not edit). Options cap at 20 (`--all-options`).
- Refs: one of `--source-node`/`--asset`/`--library-item`/`--file`/`--design-sheet` -> `slot_id`; reference in `--prompt` as `@{<slot_id>}` (`\@{` literal).
- Deletes default to `dry_run: true`; add `--apply`. `kurobako asset delete <asset_id> --apply` rejects Tier 1 uses; Tier 2 needs `--detach-outputs`.
- Optional `--revision <n>` optimistic lock. CLI writes bypass undo (`kurobako project delete <project_id> --apply` clears it). Credentials are read-only.

## Disclosure
- Args/flags: `kurobako <domain> <cmd> --help`
- Schemas & errors: `kurobako discover [path...]` (`kurobako discover --all`)
- Options: `kurobako model get --provider <id> --model <id> --options <key>`
