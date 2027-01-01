# oops

[![Tests](https://github.com/devtarun/oops/actions/workflows/test.yml/badge.svg)](https://github.com/devtarun/oops/actions/workflows/test.yml)

Undo for any folder, whoever changed it: you, a script or an AI agent.

<img src="docs/demo.gif" width="640" alt="Terminal: rm -rf deletes src and .env from a project, then oops undo brings all four files back.">

It saves a snapshot about 1.5 seconds after files stop changing. It doesn't need git, and never touches your
git history. Snapshots stay on your computer.

    cd my-project
    oops on          # protect this folder
    oops             # see what changed, and pick a point to go back to

## Install

Needs Node 22 or newer, on Windows, macOS or Linux. There are no dependencies.

    git clone https://github.com/devtarun/oops.git
    cd oops
    npm link

## Commands

| | |
|---|---|
| `oops` | List changes, newest first, and pick one to go back to before |
| `oops undo` | Undo the last change |
| `oops undo 3` | Go back to before change 3 |
| `oops undo 10m` | Go back to 10 minutes ago (`s`, `m`, `h` or `d`) |
| `oops undo src/app.js` | Bring back one file or folder. Add a number or time first to choose the point |
| `oops show 2` | Show the lines that changed |
| `oops status` | What is protected, and what is skipped |
| `oops autostart off` | Don't start watching at login. `on` turns it back on |
| `oops off` | Stop protecting this folder. `--forget` also deletes its history |

It asks before changing anything; `-y` skips the question. If a whole folder is gone, use
`oops undo --in path/to/folder`.

## Starting at login

`oops on` also makes oops start when you log in, so watching resumes after a restart. `oops autostart off` stops that,
and so does `oops off` for the last folder. What it adds:

- **Windows:** an entry in Task Manager, under Startup apps
- **macOS:** `~/Library/LaunchAgents/com.github.devtarun.oops.plist`. macOS may ask whether `node` can use your Desktop,
  Documents or Downloads folder. If you protect a project there, allow it, or changes can't be saved
- **Linux:** a systemd user service, `~/.config/systemd/user/oops.service`. Without systemd, run any `oops` command after
  a restart instead

If you move this folder or your Node installation, the next `oops` command after a restart repairs the entry.

## What it promises

- Before an undo, it saves what is there now. So you can undo an undo: run `oops undo` again.
- It never overwrites or deletes a file whose current contents it could not save. It leaves it and tells you.

## What it saves

Everything except:

- `.git`, `node_modules`, `.venv` and similar folders
- folders that `.gitignore` lists. Ignored *files*, such as `.env`, are saved, because git can't bring them back
- files over 20 MB, and links
- anything in `.oopsignore`, which uses `.gitignore` syntax. `!name/` brings back a skipped folder

**So copies of your secrets are kept in `~/.oops`.** To avoid that, add `.env` to `.oopsignore` before `oops on`.

It keeps every snapshot for a day, then one an hour for a week, then one a day for 30 days.

## Limits

- It is not a backup: snapshots are on the same disk.
- Changes made within a second or two of each other are saved as one, and a file that is created and deleted
  within that time is never saved.
- A database that is in use may be saved mid-write.

## Development

    npm test

`lib/store.js` holds snapshots and restoring, `lib/daemon.js` the background watcher,
`lib/autostart.js` starting at login, and `lib/cli.js` the commands.
Set `OOPS_HOME` to keep a trial apart from your real history, and `OOPS_DEBUG=1` for full errors.
`python docs/make-demo.py` remakes the GIF from a real run.

## License

[MIT](LICENSE)
