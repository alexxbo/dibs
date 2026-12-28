# Devices, ports and inventory.yaml

[← dibs README](../README.md)

## Devices and selectors

A device is named by its id (a simulator's udid, an AVD name, a phone's serial, or an id you pinned), or by a class:

| Selector | Matches |
| -------- | ------- |
| `ios:iphone`, `ios:iphone@27` | an iPhone simulator with the iPhone product family and exactly one integrated display, optionally on iOS 27 |
| `ios:ipad` | an iPad simulator |
| `android:phone` | an AVD whose smallest width in `config.ini` is under 600 dp |
| `android:tablet` | an AVD with 600 dp or more; an AVD whose `config.ini` cannot be read has no class |
| `tag:<name>` | a device you tagged in `inventory.yaml` |

A class takes the first free match: your own lease, then a free device dibs booted, then a shut-down device, newest iOS
runtime first. A device someone booted without a lease is skipped; `dibs adopt` leases it. A class matches simulators and emulators only; lease a
cabled phone by its udid or serial. A cabled iOS device gets a class only when its name starts with iPhone or iPad.

Each class, tag or `a|b` of one take gets a device of its own. When they overlap, as `ios:iphone ios:iphone@27` do, dibs shares
the free devices out so that each gets one, in whatever order you write them. The take is busy only when no such split exists.

`dibs take ios:iphone android:phone port` takes every resource or none of them. dibs never creates or clones a device, and deletes one only when
you pass a `doctor` delete flag. It reads the state of the machine with `xcrun simctl`, `plutil`, `xcrun xctrace`, `emulator`, `adb` and `lsof`.
It also runs `sandbox-exec` (to tell whether a sandbox hides processes), `ps` (to read when a process started), `git`
(to find the worktree of the caller) and `launchctl` (to see whether there is a graphical session).
If a tool that the take needs is missing or does not answer, the take fails with its own error instead of guessing that nothing runs.

## Ports

`port` returns the first port of your range that no lease and no listening process holds, and the same port again to the
same owner. The range is 19000 to 19999 unless you change it. `port+4000` adds the port 4000 above it (Maestro next to Metro).
What frees a port (`give`, the end of a `dibs run`, `doctor --fix`) also frees the ports taken above it this way.

If you hold several ports, `port+N` counts from the one that already has a port taken above it this way, else from the lowest. `env`
names that same port `DIBS_PORT`, so `DIBS_PORT_PLUS_4000` is always `DIBS_PORT` plus 4000. `DIBS_PORTS` lists every port you hold.

One port never serves two purposes: `take port port port+1` answers with three ports. If you already hold a port and the one N
above it is yours for something else, or would be past 65535, the take exits 7 and leases nothing.

## Settings in `inventory.yaml`

`inventory.yaml` is optional. Create `inventory.yaml` in the registry folder (`$DIBS_HOME`, else
`$MACHINE_HOME`, else `~/.machine`) only to override the defaults (exclude a
simulator you use yourself, pin an id, tag devices, change the port range, pools or disk thresholds). See
[`inventory.example.yaml`](../inventory.example.yaml). A file that lists `devices:` is the old hand-kept inventory and
still works: only the devices it lists can be leased, under their listed ids. A `pin` of a listed device is a second
name for it.

A simulator udid can be in upper or lower case, in the file and on the command line. The udid of a cabled iPhone or iPad
that has a dash can too. All other names must match exactly.

dibs refuses the whole file, with exit 1, when a key is unknown, when one name could mean two devices, when a device is
listed or pinned twice, or when a udid, AVD name or number is not one that dibs can use. The message says what to fix.

## Renamed ids

This matters only when you change an id or a pin in `inventory.yaml` while a lease under it is held.

Give back leases held under a `devices:` id or a pin before you remove or rename it in `inventory.yaml`. While such a
lease is held, it keeps the old name: the device stays busy for others, `devices` shows that lease on it, and `give` and `save` take
the new name. `dibs env` and `dibs run` name its device by the id that the device has now, not the device that got the old id.
If you rename the id of a device you hold and take it again, you hold it under both ids, and dibs shuts it down only after you give both back.
If you move the id to another device and take it again, one lease holds both devices, and its give shuts down each that dibs booted. When that
other device runs, dibs did not boot it and you do not hold it, the take exits 6, as for any device someone else booted.
If an id that another owner holds moves to a device you hold, you can still take that device again, and `give` of that id gives back your
lease. When your lease has an old id of the device as its name, the take answers with a second lease, named by the udid, AVD name or serial:
give both back, as a `give` of the moved id does.
If an id that another owner holds moves to a device that nobody holds, you can take that device. Your lease is then named by its udid, AVD name
or serial, because the id is still the name of the other lease. `give` takes that name and the id. A lease that dibs 0.3.0 or older took says
which device it holds only if dibs booted that device. A lease of an Android phone that `devices:` lists
without a `serial` says it only if the take asked `adb`, as a take by a tag does. While somebody else holds a lease that does not say it,
every device that has its name stays busy, and so does every device whose id has moved to it from another lease.
`dibs doctor` flags a device that runs without a lease (`booted-without-lease`) also when its id is the name of a lease of another device, and
names it by its udid or AVD name. While anybody holds a lease that does not say which device it holds, it flags no device whose id has moved.
