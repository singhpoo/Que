"""Check a local native archive without extracting or executing its contents."""
from pathlib import Path, PurePosixPath
import re
import sys
import tarfile


def check(filename):
    root = Path(__file__).resolve().parents[1]
    with tarfile.open(filename, "r:gz") as archive:
        members = archive.getmembers()
        names = {m.name for m in members}
        if len(names) != len(members):
            raise ValueError("Duplicate archive entries")
        for m in members:
            path = PurePosixPath(m.name)
            if not m.isfile() or path.is_absolute() or ".." in path.parts:
                raise ValueError(f"Expected a regular relative file: {m.name}")
        if not archive.getmember("bin/que").mode & 0o111:
            raise ValueError("The native driver must be executable")
        for name in ("package.json", "instructions.txt", "que.mjs", "view.mjs", "que.py"):
            if archive.extractfile(name).read() != (root / name).read_bytes():
                raise ValueError(f"Outdated client file: {name}")

        # Every relative file link in a shipped guide must work offline.
        for name in sorted(names):
            if not name.endswith(".md"):
                continue
            text = archive.extractfile(name).read().decode("utf-8")
            for link in re.findall(r"\[[^\]]+\]\(([^) ]+)\)", text):
                target = link.split("#", 1)[0]
                if not target or target.startswith(("https://", "http://")):
                    continue
                local = PurePosixPath(name).parent / target
                if str(local) not in names:
                    raise ValueError(f"Missing target in {name}: {local}")
        for name in ("examples/appointments.mjs", "examples/flight-form.mjs",
                     "examples/open-menu.mjs", "examples/compare-trips.mjs"):
            if archive.extractfile(name).read() != (root / name).read_bytes():
                raise ValueError(f"Outdated example: {name}")
    print(f"Checked {len(names)} files, native client examples and local guide links")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 test/check_archive.py dist/<native-archive>.tgz")
    check(sys.argv[1])
