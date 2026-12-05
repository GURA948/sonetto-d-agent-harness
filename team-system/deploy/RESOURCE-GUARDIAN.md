# Resource Guardian opt-in tick

This timer is **read-only** and inert by default. It runs:

1. `resource_guardian_cli.py check` — host disk/inode/MemAvailable sample
   with the dispatch policy. Product dispatch also samples its current workspace
   and shared repository. Use `check --mount /absolute/mount` for another mount;
2. `resource_guardian_cli.py preview <project>` — settled, generation-owned
   process directories only.

It never calls `cleanup-apply`, never moves or deletes a directory, and never
touches a shared systemd unit.

## Install (user units, no root)

```bash
install -m 0755 team-system/deploy/sonetto-resource-guardian.sh ~/.local/bin/sonetto-resource-guardian
mkdir -p ~/.config/systemd/user
cp team-system/deploy/sonetto-resource-guardian.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now sonetto-resource-guardian.timer
systemctl --user list-timers sonetto-resource-guardian.timer
```

The service is skipped until `~/.config/sonetto/resource-guardian.env` exists
(`ConditionPathExists`). Copy `resource-guardian.env.example` and fill the
absolute project/CLI/log paths.

## Stop

```bash
systemctl --user disable --now sonetto-resource-guardian.timer
rm ~/.config/sonetto/resource-guardian.env   # optional; the file alone gates it
```

## Safety

- Same host/uid as the product adapter; no credentials are read.
- Explicit project path; no directory scan or wildcard discovery.
- `check` and `preview` are read-only. Operators run cleanup commands manually.
- Do not enable on a host where the Linux regression has not passed.

## Restore a quarantine batch

Keep reversibly quarantined files on the same filesystem as their original process
directories. Take the batch directory name from the applied report and pass the
original project and quarantine directories.

```sh
python3 -B team-system/resource_guardian_cli.py cleanup-restore /absolute/project \
  --quarantine /absolute/quarantine --batch 20261129T120000Z-a1b2c3
```

The report lists restored and skipped entries. A skipped entry returns exit code
2. An occupied destination, a missing original parent or a cross-filesystem
move leaves the entry in quarantine when its source is still present. Preserve
the manifest and source files for follow-up.
