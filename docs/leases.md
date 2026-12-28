# Owners and how long a lease lives

[← dibs README](../README.md)

## Owners

| Owner | How it is chosen | The lease ends |
| ----- | ---------------- | -------------- |
| checkout | inside git, the real path of the worktree root; in a submodule, that of the checkout around it (or `--checkout <path>`) | when the path is gone; `doctor` flags one older than 24 h |
| process | outside git, the process that called `dibs`, named by pid and start time | when that process exits, or later, when the `dibs run --take` that uses the lease and its command have ended; a reused pid does not count |
| run | `--run <id>` | at `dibs give --run <id>`; `doctor` flags one older than 24 h |
| human | only with `--human` | at `dibs give`; `doctor` flags one older than 24 h |

## One worktree, one owner

Inside git the owner is the worktree, not the agent. All agents that work in one worktree are one owner: an agent and its
subagent, or two sessions in one folder. The second `take` of a class or a port exits 0 with the device and port that the
first one got, and a bare `dibs give` from either is for the whole worktree: it gives back every lease and shuts down what
dibs booted. An agent that may share its worktree passes its own literal `--run <id>` to every `take`, `env` and `give`,
and also to `save`, `adopt` and `run`.

A submodule, at any depth, belongs to the checkout around it, so agents in two submodules of one checkout are one owner too. A
separate repository inside the checkout, or a linked worktree there, is an owner of its own. `--checkout <path>` names exactly
that folder, in any letter case when the disk ignores case.

## Give back

`dibs give` prints the leases that it gave back. From another folder (a separate repository inside the checkout, a folder outside git) or with
another `--run` id than the take, it acts for that other owner: your leases stay. If that owner holds nothing, it prints an
empty list, `{ "leases": [] }`, and exits 0. Check the list.

`give` takes a resource by the name `dibs list` shows and, for a device, by every name `take` accepts: its id, pinned id,
udid, AVD name or serial. When `dibs list` shows a name for the lease of another owner, and `inventory.yaml` now has that id on a device you
hold, `give` means your lease. With `--force` and no owner it means the lease that `dibs list` shows under that name.

`give` also takes the other words of a `take`: a class, `tag:<name>`, `a|b`, `port` and `port+4000`. Such a word means only leases of
the owner that gives them back. `--force` without `--run`, `--checkout` or `--human` has no owner, so it needs the device or port
itself. If more of your leases match than you named, `give` exits 1, names them and gives nothing back. After
`dibs take ios:iphone ios:iphone`, give both back with `dibs give ios:iphone ios:iphone`, or name one by its id. When you moved a pin
to another device and took it again, one lease holds both devices: a `give` of only one of them also exits 1 and names the lease, which
you give back by its own name.

## Leases of dead owners

Every `take`, `list` and `doctor` first drops the leases of dead owners, inside the same write transaction. One such lease
stays: that of a dibs killed while it shut a device down ([booting](booting.md#shutting-down-and-failed-boots)). There is no timeout
and no queue. `doctor --fix` frees old run leases; it never frees a human lease or an old checkout lease.

A path is gone only when the system says that nothing is there. A folder that dibs may not look into keeps its lease, and so
does a checkout on a volume that is not mounted now, wherever it was mounted when you took the lease. If the volume does not come
back, give the lease back with `--force`.

When a `dibs run` or a `take --boot` dies without an answer (SIGKILL, a crash, a restart of the Mac), its lease stays.
The command of the run can still be in progress, so dibs does not free the lease. `doctor` flags it (`dead-run-lease`): check
that nothing uses the device, then `dibs give --force <resource>`. A lease of a process owner, outside git, also ends by itself
once that process has exited and so has the command of the run.

## Outside a git worktree

A process owner is the parent of `dibs`, which is usually a shell. A tool that runs each command in a fresh shell
should use `--run <id>` or work inside a git worktree. Outside git, a `dibs` call inside `$(...)` or in the background can
belong to a short-lived subshell: it sees none of the script's leases, and a lease it takes ends with it. There, pass the
same `--run <id>` to every `take`, `env` and `give`.

`dibs run --take` needs no `--run` there: `dibs run --take ios:iphone -- npm test &` keeps the iPhone simulator until its command ends, also when
the script that started it ended before. What the command takes itself stays at least as long, also when the script
held it already. The script's other leases end with the script. Outside git, a `dibs` call that the command makes
without an owner flag has the owner of the run: `dibs env` shows the run's leases, and a bare `dibs give` gives back all that this
owner holds. Only a run with `--human` does not pass its owner on. Inside a git worktree the owner of a call is that worktree, as always.

dibs exits 1 rather than act for an owner you did not mean: when `--run` or `--checkout` is empty, and when `--checkout`
names a path that does not exist (`give` and `env` accept a removed worktree). Without an owner flag it also exits 1 when
git cannot say whether the folder is in a worktree (it refuses the repository, is not on `PATH`, does not answer in 30 s, or
the folder is inside `.git` or a bare repository), and, outside git, when the process that called it has already ended. A
launchd job that runs `dibs take` directly outside git therefore needs `--run`. `dibs run` does not: when its caller has ended, the run
itself owns the leases. A `dibs run --pool` without `--take` holds no lease, so the default owner never stops it.

## Where the registry is

Registry and inventory live in `$DIBS_HOME`, else `$MACHINE_HOME`, else `~/.machine`. A registry written by an earlier
version is upgraded in place on first use and keeps its leases.

## Waiting for a busy resource

Leases never wait unless you pass `--wait`: a busy resource fails at once with the holder named, so an agent can pick another
device. `--wait <sec>` retries the same take for you, with no queue, also after exit 11 (the registry stayed locked).
