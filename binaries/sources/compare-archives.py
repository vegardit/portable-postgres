# SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
# SPDX-License-Identifier: Apache-2.0

"""Compare pinned tar members without extracting or executing either upstream source."""

import hashlib
import json
import re
import sys
import tarfile
from pathlib import PurePosixPath

# Files that state license terms or attributions rather than implementing code.
# Covers at least the names that isLicenceFile in binaries/artifact/notice-scan.ts fingerprints for the target reviews.
LICENSE_FILE = re.compile(
    r"(?i)^(?:(?:licen[cs]e|copying|copyright|notice|patents|unlicense)s?(?:[._-].*)?|.*\.licen[cs]e)$")
# License terms named in source text. A change that names terms its location did not name before needs a decision.
LICENSE_TERMS = [
    (name, re.compile(pattern, re.IGNORECASE)) for name, pattern in [
        # A header line usually continues with code, so the expression ends at its own LF or CRLF line end.
        ("spdx", rb"(?m)SPDX-License-Identifier:[ \t]*([^\r\n*]*?)[ \t]*(?:\*/|-->|\r?$)"),
        ("agpl", rb"affero\s+general\s+public\s+licen[cs]e"),
        ("lgpl", rb"(?:lesser|library)\s+general\s+public\s+licen[cs]e"),
        ("gpl", rb"gnu\s+general\s+public\s+licen[cs]e"),
        ("mpl", rb"mozilla\s+public\s+licen[cs]e"),
        ("apache", rb"apache\s+licen[cs]e"),
        ("mit", rb"\bmit\s+licen[cs]e"),
        ("bsd", rb"\bbsd\s+licen[cs]e"),
        ("epl", rb"eclipse\s+public\s+licen[cs]e"),
        ("cddl", rb"common\s+development\s+and\s+distribution\s+licen[cs]e"),
        ("sspl", rb"server\s+side\s+public\s+licen[cs]e"),
        ("busl", rb"business\s+source\s+licen[cs]e"),
        ("timescale", rb"timescale\s+licen[cs]e"),
        ("elastic", rb"elastic\s+licen[cs]e"),
        ("commons-clause", rb"commons\s+clause"),
        ("creative-commons", rb"creative\s+commons"),
        ("artistic", rb"artistic\s+licen[cs]e"),
        ("boost", rb"boost\s+software\s+licen[cs]e"),
        ("public-domain", rb"public\s+domain"),
        ("proprietary", rb"\bproprietary\b|\bconfidential\b"),
    ]
]
SCAN_LIMIT = 8 * 1024 * 1024


def license_terms(data):
    terms = set()
    for name, pattern in LICENSE_TERMS:
        for match in pattern.finditer(data):
            terms.add(name + ":" + b" ".join(match.group(1).split()).decode("utf-8", "replace")
                      if name == "spdx" else name)
    return frozenset(terms)


def inventory(archive, extension, version):
    entries = {}
    terms = {}
    control_versions = {}
    root = None
    size = 0
    with tarfile.open(archive, "r|*") as source:
        for member in source:
            path = PurePosixPath(member.name)
            if path.is_absolute() or ".." in path.parts or not path.parts:
                raise ValueError(f"Unexpected source path: {path}")
            root = root or path.parts[0]
            if path.parts[0] != root:
                raise ValueError("Source archive has multiple roots")
            if len(path.parts) == 1 and member.isdir():
                continue
            key = "/".join(path.parts[1:])
            if not key or key in entries:
                raise ValueError(f"Ambiguous source path: {path}")
            size += member.size
            if size > 2 * 1024**3 or len(entries) >= 250000:
                raise ValueError("Source archive exceeds comparison limits")
            if member.isfile():
                with source.extractfile(member) as content:
                    if extension and path.name == extension + ".control" and member.size <= 65536:
                        # Only the quoted default_version value is interchangeable. Flags, SQL module
                        # paths and the rest of the file remain part of the comparison.
                        data = content.read()
                        pattern = rb"(?m)^(default_version[ \t]*=[ \t]*)'" + re.escape(version.encode()) + rb"'([ \t]*\r?)$"
                        normalized, count = re.subn(pattern, rb"\1'<version>'\2", data)
                        identity = hashlib.sha256(data).digest()
                        if count == 1:
                            control_versions[key] = (member.type, member.mode, hashlib.sha256(normalized).digest())
                    else:
                        # License headers sit near the top, so very large data files are only scanned there.
                        data = content.read(SCAN_LIMIT)
                        digest = hashlib.sha256(data)
                        while chunk := content.read(1024 * 1024):
                            digest.update(chunk)
                        identity = digest.digest()
                    terms[key] = license_terms(data)
            elif member.isdir():
                identity = None
            elif member.issym() or member.islnk():
                identity = member.linkname
            else:
                raise ValueError(f"Unsupported source entry: {path}")
            entries[key] = (member.type, member.mode, identity)
    if not entries:
        raise ValueError("Empty source archive")
    return entries, terms, control_versions


def licensing_changes(changed, old_terms, new_terms):
    """Changed paths that alter license files or name terms not already reviewed at their location."""
    flagged = []
    for path in changed:
        parts = path.split("/")
        if any(LICENSE_FILE.match(part) for part in parts):
            flagged.append(path)
            continue
        added = new_terms.get(path, frozenset())
        if path in old_terms:
            known = old_terms[path]
        else:
            # A new file may use only the terms of the files directly in its nearest existing directory.
            # Terms of excluded examples or tools in sibling subtrees, or anywhere for a new top-level
            # directory, say nothing about the licensing of code at the new location.
            directory = "" if len(parts) == 1 else None
            for depth in range(len(parts) - 1, 0, -1):
                candidate = "/".join(parts[:depth]) + "/"
                if any(old.startswith(candidate) for old in old_terms):
                    directory = candidate
                    break
            known = frozenset() if directory is None else frozenset().union(*(
                terms for old, terms in old_terms.items()
                if old.startswith(directory) and "/" not in old[len(directory):]))
        if added - known:
            flagged.append(path)
    return flagged


if __name__ == "__main__":
    before, after, extension, previous, current = sys.argv[1:]
    old, old_terms, old_controls = inventory(before, extension, previous)
    new, new_terms, new_controls = inventory(after, extension, current)
    # Some extensions copy the same SQL into a new versioned install script. A rename only
    # carries evidence when both entries are regular files with identical contents and mode.
    if extension:
        for path in list(old.keys() - new.keys()):
            name = extension + "--" + previous + ".sql"
            if PurePosixPath(path).name == name and old[path][0] in tarfile.REGULAR_TYPES:
                dest = path[:-len(name)] + extension + "--" + current + ".sql"
                if dest not in old and new.get(dest) == old[path]:
                    del old[path], new[dest]
    # An extension can keep its SQL version across source releases. Compare the original bytes first.
    changed = sorted(path for path in old.keys() | new.keys()
                     if old.get(path) != new.get(path)
                     and not (path in old_controls and old_controls[path] == new_controls.get(path)))
    print(json.dumps({"changed": changed, "licensing": licensing_changes(changed, old_terms, new_terms)}))
