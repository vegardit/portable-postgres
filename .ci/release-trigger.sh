# To release, change a version here and push to main. The Release workflow then builds, tests and publishes it.
# A published version can never be changed. The workflow itself prepares the next version on main afterwards.

# The PostgreSQL archives and their npm packages: the PostgreSQL version in binaries/sources/sources.json and the packaging
# revision in binaries/sources/revision.json. The workflow refuses any other version.
BINARIES_RELEASE_VERSION="18.7-r1"

# The Node.js wrapper, @vegardit/portable-postgres. You choose the version:
# - the next patch version if there are only fixes,
# - the next minor version if there is something new,
# - the next major version if code that uses the wrapper has to change. Before 1.0.0, the next minor version is enough.
# 0.0.0 means that it was never released.
NODE_WRAPPER_RELEASE_VERSION="0.0.0"
