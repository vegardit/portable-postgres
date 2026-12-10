# SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
# SPDX-License-Identifier: Apache-2.0

"""Compare pinned tar members without extracting or executing either upstream source."""

import base64
import difflib
import hashlib
import json
import re
import sys
import tarfile
from pathlib import PurePosixPath

# Names that may hold license terms or attributions rather than code. The comparison only hands the text of such
# files to the updater, which decides with the notice scan's own rules whether a text changed. The pattern must
# therefore cover at least the names that isLicenceFile in binaries/artifact/notice-scan.ts recognizes.
LICENSE_FILE = re.compile(
    r"(?i)^(?:(?:licen[cs]e|copying|copyright|notice|patents|unlicense)s?(?:[._-].*)?|.*\.licen[cs]e)$")
# License names in source text. A path that names a license it did not name before needs a decision, unless the
# updater finds that license approved for the source. The updater knows each name below by its exact spelling.
# A short form is matched only where prose would not use the same letters as a word.
LICENSE_NAMES = [
    (name, re.compile(pattern)) for name, pattern in [
        ("AGPL", rb"(?i:affero\s+general\s+public\s+licen[cs]e)|(?<![A-Za-z])AGPL(?:v?\d|-\d)?(?![A-Za-z])"),
        ("LGPL", rb"(?i:(?:lesser|library)\s+general\s+public\s+licen[cs]e)|(?<![A-Za-z])LGPL(?:v?\d|-\d)?(?![A-Za-z])"),
        ("GPL", rb"(?i:gnu\s+general\s+public\s+licen[cs]e)|(?<![A-Za-z])GPL(?:v?\d|-\d)?(?![A-Za-z])"),
        ("MPL", rb"(?i:mozilla\s+public\s+licen[cs]e)|(?<![A-Za-z])MPL-\d"),
        ("Apache-2.0",
         rb"(?i)apache\s+(?:software\s+)?licen[cs]e,?\s+(?:version\s+)?2(?:\.0)?\b|\bApache-2\.0\b"),
        # Any other mention leaves the version open, and the versions differ in their terms.
        ("Apache (version not stated)",
         rb"(?i)apache\s+(?:software\s+)?licen[cs]e(?!,?\s+(?:version\s+)?2(?:\.0)?\b)"),
        ("MIT", rb"(?i)\bmit\s+licen[cs]e"),
        # A suffix names another license: lz4 names BSD-2-Clause-Patent, which adds a patent grant.
        ("BSD-3-Clause",
         rb"(?i)\bbsd[- ]3[- ]clause\b(?!-[A-Za-z])|\b3[- ]clause\s+bsd\b"
         rb"|\b(?:new|modified|revised)\s+bsd\s+licen[cs]e"),
        ("BSD-2-Clause",
         rb"(?i)\bbsd[- ]2[- ]clause\b(?!-[A-Za-z])|\b2[- ]clause\s+bsd\b|\bsimplified\s+bsd\s+licen[cs]e"),
        ("BSD (other variant)",
         rb"(?i)\bbsd[- ]\d[- ]clause-[A-Za-z]+|\bbsd[- ][014-9][- ]clause\b|\b[014-9][- ]clause\s+bsd\b"),
        # Any other mention does not say which BSD variant applies.
        ("BSD (variant not stated)",
         rb"(?i)(?<!new\s)(?<!modified\s)(?<!revised\s)(?<!simplified\s)(?<!clause\s)\bbsd\s+licen[cs]e"),
        ("ISC", rb"(?i)\bisc\s+licen[cs]e"),
        ("PostgreSQL", rb"(?i)postgresql\s+licen[cs]e"),
        ("EPL", rb"(?i)eclipse\s+public\s+licen[cs]e"),
        ("CDDL", rb"(?i)common\s+development\s+and\s+distribution\s+licen[cs]e"),
        ("SSPL", rb"(?i)server\s+side\s+public\s+licen[cs]e"),
        ("BUSL", rb"(?i)business\s+source\s+licen[cs]e"),
        ("Timescale", rb"(?i)timescale\s+licen[cs]e"),
        ("Elastic", rb"(?i)elastic\s+licen[cs]e"),
        ("Commons-Clause", rb"(?i)commons\s+clause"),
        ("Creative-Commons", rb"(?i)creative\s+commons|\bCC[- ]BY"),
        ("Artistic", rb"(?i)artistic\s+licen[cs]e"),
        ("Boost", rb"(?i)boost\s+software\s+licen[cs]e"),
        ("Unicode-3.0", rb"(?i)unicode\s+licen[cs]e\s+v(?:ersion\s+)?3\b|\bUnicode-3\.0\b"),
        ("Unicode (version not stated)", rb"(?i)unicode\s+licen[cs]e(?!\s+v(?:ersion\s+)?3\b)"),
        ("Public-Domain", rb"(?i)public\s+domain"),
        ("Proprietary", rb"(?i)\bproprietary\b|non-?commercial"),
    ]
]
# The list above cannot know every license. A capitalized name in the usual wording of a grant is reported under
# its own words when no entry recognizes it, so that it is approved nowhere. Other wordings stay unseen.
NAMED_GRANT = re.compile(
    rb"(?i:under|of|to)\s+(?i:the)\s+((?:[A-Z][A-Za-z0-9.+-]*\s+){1,4}?(?:Software\s+|Public\s+|Source\s+)?Licen[cs]e)\b")
# The GPL family is known by these names only; a longer name that ends alike is another license.
GNU_FAMILY = re.compile(rb"(?:GNU\s+)?(?:(?:Lesser|Library|Affero)\s+)?General\s+Public\s+Licen[cs]e")
# The GPL calls itself "the General Public License" in its own text.
BARE_GPL = re.compile(rb"General\s+Public\s+Licen[cs]e")
# A header line usually continues with code, so the expression ends at its own LF or CRLF line end.
SPDX = re.compile(rb"(?im)SPDX-License-Identifier:[ \t]*([^\r\n*]*?)[ \t]*(?:\*/|-->|\r?$)")
SCAN_LIMIT = 8 * 1024 * 1024
# License texts and the source files kept as notices are far smaller. A larger one is reported without its text.
TEXT_LIMIT = 1024 * 1024
DIFF_LINES = 200


def license_names(data):
    # The patterns read single-byte text. UTF-16 is marked by its byte order mark, as in the notice scan.
    if data[:2] in (b"\xff\xfe", b"\xfe\xff"):
        data = data.decode("utf-16", "replace").encode("utf-8")
    names = {name for name, pattern in LICENSE_NAMES if pattern.search(data)}
    for match in NAMED_GRANT.finditer(data):
        phrase, name = match.group(0), match.group(1)
        if BARE_GPL.fullmatch(name):
            names.add("GPL")
        elif not GNU_FAMILY.fullmatch(name) and not any(pattern.search(phrase) for _, pattern in LICENSE_NAMES):
            names.add("Unrecognized (" + b" ".join(name.split()).decode("utf-8", "replace") + ")")
    for match in SPDX.finditer(data):
        expression = b" ".join(match.group(1).split()).decode("utf-8", "replace")
        if expression:
            names.add("SPDX " + expression)
    return frozenset(names)


def inventory(archive, extension, version, notices):
    entries = {}
    terms = {}
    texts = {}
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
                    terms[key] = license_names(data)
                    if key in notices or any(LICENSE_FILE.match(part) for part in path.parts[1:]):
                        texts[key] = data if member.size <= TEXT_LIMIT else None
            elif member.isdir():
                identity = None
            elif member.issym() or member.islnk():
                identity = member.linkname
                # A link has no text of its own to compare, so the updater stops for a new or changed one.
                if key in notices or any(LICENSE_FILE.match(part) for part in path.parts[1:]):
                    texts[key] = None
            else:
                raise ValueError(f"Unsupported source entry: {path}")
            entries[key] = (member.type, member.mode, identity)
    if not entries:
        raise ValueError("Empty source archive")
    return entries, terms, control_versions, texts


def added_names(changed, old_terms, new_terms):
    """The license names of each changed path that its location did not name before."""
    flagged = {}
    for path in changed:
        parts = path.split("/")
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
            flagged[path] = sorted(added - known)
    return flagged


def narrowed_names(changed, old_terms, new_terms):
    """Both name sets of each changed file that no longer names a license it named before and still names one."""
    return {
        path: {"before": sorted(old_terms[path]), "after": sorted(new_terms[path])}
        for path in changed
        if path in old_terms and new_terms.get(path) and old_terms[path] - new_terms[path]
    }


def readable(data):
    """The text as the updater decodes it for its decision, so that the diff shows what was compared."""
    if data[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return data.decode("utf-16", "replace")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("latin-1")


def handed_over(changed, old, new, old_texts, new_texts):
    """Both texts of each changed license-like file or shipped notice, for the updater to compare."""
    result = []
    for path in changed:
        if path not in old_texts and path not in new_texts:
            continue
        before, after = old_texts.get(path), new_texts.get(path)
        entry = {
            "path": path,
            # An entry that is present without text is too large or a link.
            "oldPresent": path in old,
            "newPresent": path in new,
            "old": None if before is None else base64.b64encode(before).decode(),
            "new": None if after is None else base64.b64encode(after).decode(),
        }
        if before is not None and after is not None:
            lines = [readable(text).splitlines() for text in (before, after)]
            diff = list(difflib.unified_diff(*lines, "old", "new", n=2, lineterm=""))
            if len(diff) > DIFF_LINES:
                diff = diff[:DIFF_LINES] + [f"... {len(diff) - DIFF_LINES} more lines"]
            entry["diff"] = "\n".join(diff)
        result.append(entry)
    return result


if __name__ == "__main__":
    before, after, extension, previous, current, notice_paths = sys.argv[1:]
    # The source files that ship as notices, by path in the source tree.
    notices = frozenset(json.loads(notice_paths))
    old, old_terms, old_controls, old_texts = inventory(before, extension, previous, notices)
    new, new_terms, new_controls, new_texts = inventory(after, extension, current, notices)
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
    print(json.dumps({
        "changed": changed,
        "names": added_names(changed, old_terms, new_terms),
        "narrowed": narrowed_names(changed, old_terms, new_terms),
        "texts": handed_over(changed, old, new, old_texts, new_texts),
    }))
