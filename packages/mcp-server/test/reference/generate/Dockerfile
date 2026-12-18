# Reference image: the trusted programs whose answers the reference tests compare against
#. It only produces test/reference/expected/; `npm test` never needs it.
#
#   sh test/reference/generate/run.sh        (from packages/mcp-server)
#
# rocker/r-ver pins R and installs CRAN packages as binaries from a dated Posit Package
# Manager snapshot, so a rebuild gets the same package versions.
FROM rocker/r-ver:4.4.2
RUN install2.r --error --skipinstalled jsonlite lmom hydroGOF
WORKDIR /ref
CMD ["sh", "-c", "for s in generate/*.R; do Rscript \"$s\" || exit 1; done"]
