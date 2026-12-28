# dibs run, pools and signals

[← dibs README](../README.md)

## Run a command

`dibs run [--take <selector>] [--pool <name>] -- <command>` holds the leases and the pool slot for as long as the command runs,
then kills the command's whole process group, so a build tool's leftover children cannot keep a device or port busy.
When a device of `--take` is busy, the call fails at once with exit 2; `--wait <sec>` retries it, as for `dibs take`.
`--note <text>` is stored with the leases. `--timeout` is only the wait for the pool slot; it does not end the command. A flag that would do
nothing is refused with exit 1: `--timeout` without `--pool`, and `--wait`, `--note`, `--boot` or `--keep-booted` without `--take`.

With `--take`, the command gets the `DIBS_` variables of everything its owner holds when it starts, and none that it would
inherit for a device or port. That includes a device the owner took in another shell while the run waited or booted. When the
tools of one platform do not answer, the command starts without the variables of the devices that only they can name, and
stderr names the platform.

## What dibs run gives back

When the command ends, `dibs run` gives back what `--take` leased, and shuts down the devices among it that dibs booted,
unless you pass `--keep-booted`. That includes a device that the command itself gave back and took again for the same
owner, and a `port+N` that the command took above such a port. Any other device the command leased stays leased.

A device or port that the same owner got in another shell while the command ran, with `take` or `adopt`, stays leased until
someone gives it back, and the device keeps running. One that another `dibs run` uses, or that a `take --boot` still waits
for, is left to that call. dibs knows its command's own calls by the variables `DIBS_RUNS` and `DIBS_RUN_OWNERS`, which it sets for the
command. If the command clears its environment and then takes the device, dibs counts that as another shell.

## Pools

You set a pool and its number of slots in `inventory.yaml`, under `pools:` ([settings](devices.md#settings-in-inventoryyaml)). A pool that is not there exits 3.

`dibs run` waits for a free pool slot up to `--timeout` seconds (default 1800) and exits with the
command's own code. A nested `dibs run` of a pool the process tree already holds runs at once. A slot of a dead holder
is freed, also when another program has the holder's process id by now.

Nest different pools in one fixed order everywhere, for example always `build` outside and `test` inside. Two runs that nest them in
opposite order wait for each other: each holds the slot that the other one needs. dibs does not detect this. The first inner run whose
`--timeout` passes exits 5, by default after 30 minutes.

A slot has no time limit. `doctor` flags one held for 24 hours or more (`old-pool-slot`), and it is free when the process it names ends.
dibs 0.3.0 and older did not record when that process started, so such a slot can stand on a process id that another program has now.
`doctor --fix` frees a slot like that after 24 hours, also when its command still runs.

## Stop a command

To stop a command early, send SIGTERM to `dibs`. It passes the signal to the command's process group and waits up to 10
seconds. Then it ends what is left of the group with SIGKILL and waits up to 5 seconds until that is gone. After that it
gives back its leases and frees the slot. A command that cleans up in time keeps its exit code; a command that SIGKILL
ended gives 137. What a finished command leaves behind gets the same 10 seconds. A nested `dibs run` waits half as long
as the run around it, so it ends its own command first. SIGINT, SIGHUP and SIGQUIT (`Ctrl-\`) are passed on with no time limit.

No program can act on SIGKILL. If `dibs run` itself gets it, the command runs on. Its pool slot is freed when it ends. What
happens to the leases from `--take` is under [leases of dead owners](leases.md#leases-of-dead-owners); `dibs give`, with the same `--run <id>`
if you passed one, gives them back.

If the registry stays locked for 15 seconds while `dibs run` records the command it just started in the pool, it ends the
command in the same way, gives back its leases and exits 11, whatever the command's own code is.

## Signals before the command starts

SIGTERM, SIGINT (Ctrl-C), SIGHUP or SIGQUIT stops a `take --boot` that waits for a device or boots it, and a
`dibs run --take`, with or without `--boot`, that has not started its command yet. dibs shuts down what the call started, gives back
what it leased and exits 143, 130, 129 or 131; `run` does not start its command. A device that another owner has leased
since, or that a later call of the same owner took again after a give, stays with that holder. A device or port that another
call of the same owner uses stays too (see [overlapping calls](booting.md#overlapping-calls)). This takes a few seconds, so a caller that also sends
SIGKILL should wait 15 seconds first.
