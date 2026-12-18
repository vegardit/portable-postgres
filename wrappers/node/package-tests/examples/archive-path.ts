// Only checked by the compiler: the interface of the binaries package for those who extract the archive themselves.
import { archivePath, type Target } from "@vegardit/portable-postgres-binaries";

const target: Target = "linux-x64-glibc";
const archive: string | undefined = archivePath(target);
console.log(archive);
// @ts-expect-error Undefined when the platform package is not installed.
console.log(archive.length);
// @ts-expect-error Not a target of the release.
archivePath("linux-x64");
